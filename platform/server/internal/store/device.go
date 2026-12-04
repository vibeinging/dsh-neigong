package store

import (
	"context"
	"crypto/rand"
	"database/sql"
	"errors"
	"strings"
	"time"
)

const userCodeAlphabet = "BCDFGHJKLMNPQRSTVWXZ23456789"

type DeviceCode struct {
	ID               int64  `json:"id"`
	DeviceHash       string `json:"-"`
	UserCode         string `json:"user_code"`
	ClientName       string `json:"client_name"`
	ClientOS         string `json:"client_os"`
	ClientVersion    string `json:"client_version"`
	ClientIP         string `json:"client_ip"`
	IntervalSeconds  int    `json:"interval_seconds"`
	Scopes           string `json:"scopes"`
	Status           string `json:"status"`
	UserID           *int64 `json:"user_id"`
	TokenID          *int64 `json:"token_id"`
	TokenSealed      []byte `json:"-"`
	ConnectionSealed []byte `json:"-"`
	ConnectionLink   bool
	// 客户端声明了自己会刷新令牌：批准时签一对短的访问令牌 + 刷新令牌，而不是一枚长期滑动令牌
	Refresh    bool
	LastPollAt *time.Time `json:"last_poll_at"`
	ExpiresAt  time.Time  `json:"expires_at"`
	CreatedAt  time.Time  `json:"created_at"`
}

const deviceColumns = `id, device_hash, user_code, client_name, client_os, client_version, client_ip, interval_seconds, scopes,
	status, user_id, token_id, token_sealed, connection_sealed, connection_link, last_poll_at, expires_at, created_at, refresh`

func scanDevice(row interface{ Scan(...any) error }) (*DeviceCode, error) {
	var d DeviceCode
	var userID, tokenID sql.NullInt64
	var sealed []byte
	var poll sql.NullTime
	err := row.Scan(&d.ID, &d.DeviceHash, &d.UserCode, &d.ClientName, &d.ClientOS, &d.ClientVersion, &d.ClientIP, &d.IntervalSeconds, &d.Scopes,
		&d.Status, &userID, &tokenID, &sealed, &d.ConnectionSealed, &d.ConnectionLink, &poll, &d.ExpiresAt, &d.CreatedAt, &d.Refresh)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	if userID.Valid {
		d.UserID = &userID.Int64
	}
	if tokenID.Valid {
		d.TokenID = &tokenID.Int64
	}
	d.TokenSealed = sealed
	if poll.Valid {
		d.LastPollAt = &poll.Time
	}
	return &d, nil
}

func NewUserCode() string {
	b := make([]byte, 8)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	for i := range b {
		b[i] = userCodeAlphabet[int(b[i])%len(userCodeAlphabet)]
	}
	return string(b)
}

func NormalizeUserCode(code string) string {
	code = strings.ToUpper(strings.TrimSpace(code))
	code = strings.ReplaceAll(code, "-", "")
	return code
}

func FormatUserCode(code string) string {
	code = NormalizeUserCode(code)
	if len(code) == 8 {
		return code[:4] + "-" + code[4:]
	}
	return code
}

func (s *Store) CreateDeviceCode(ctx context.Context, d *DeviceCode, deviceHash string) error {
	d.DeviceHash = deviceHash
	d.UserCode = NormalizeUserCode(d.UserCode)
	d.CreatedAt = now()
	if d.IntervalSeconds == 0 {
		d.IntervalSeconds = 5
	}
	err := s.db.QueryRowContext(ctx, `INSERT INTO device_codes (device_hash, user_code, client_name, client_os, client_version, client_ip, interval_seconds, scopes,
		status, user_id, token_id, token_sealed, last_poll_at, expires_at, created_at, connection_link, refresh)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
		RETURNING id`,
		deviceHash, d.UserCode, d.ClientName, d.ClientOS, d.ClientVersion, d.ClientIP, d.IntervalSeconds, d.Scopes,
		d.Status, d.UserID, d.TokenID, d.TokenSealed, d.LastPollAt, d.ExpiresAt, d.CreatedAt, d.ConnectionLink, d.Refresh).Scan(&d.ID)
	return err
}

func (s *Store) DeviceByUserCode(ctx context.Context, code string) (*DeviceCode, error) {
	return scanDevice(s.db.QueryRowContext(ctx, "SELECT "+deviceColumns+" FROM device_codes WHERE user_code = $1", NormalizeUserCode(code)))
}

func (s *Store) DeviceByHash(ctx context.Context, hash string) (*DeviceCode, error) {
	return scanDevice(s.db.QueryRowContext(ctx, "SELECT "+deviceColumns+" FROM device_codes WHERE device_hash = $1", hash))
}

func (s *Store) DeviceByConnectionHash(ctx context.Context, hash string) (*DeviceCode, error) {
	return scanDevice(s.db.QueryRowContext(ctx, "SELECT "+deviceColumns+" FROM device_codes WHERE connection_hash = $1", hash))
}

type DeviceApproval struct {
	SessionHash      string
	ConnectionHash   string
	ConnectionSealed []byte
	// 批准时一并签出的第一枚刷新令牌（AccessTokenID 由这里填）；为 nil 表示这次登录不自动续期
	Refresh *RefreshToken
}

func (s *Store) PollDevice(ctx context.Context, code string, interval time.Duration) (bool, error) {
	d, err := s.DeviceByUserCode(ctx, code)
	if err != nil {
		return false, err
	}
	t := now()
	if d.LastPollAt != nil && d.LastPollAt.Add(interval).After(t) {
		_, _ = s.db.ExecContext(ctx, "UPDATE device_codes SET interval_seconds = interval_seconds + 5 WHERE id = $1", d.ID)
		return true, nil
	}
	_, err = s.db.ExecContext(ctx, "UPDATE device_codes SET last_poll_at = $1 WHERE id = $2", t, d.ID)
	return false, err
}

func (s *Store) ApproveDevice(ctx context.Context, code string, userID int64, token *AccessToken, tokenHash string, sealed []byte, approval ...DeviceApproval) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var d DeviceCode
	var userIDNull, tokenIDNull sql.NullInt64
	var sealedExisting []byte
	var poll sql.NullTime
	err = tx.QueryRowContext(ctx, `SELECT `+deviceColumns+` FROM device_codes WHERE user_code = $1 AND status = 'pending' AND expires_at > $2 FOR UPDATE`,
		NormalizeUserCode(code), now()).Scan(&d.ID, &d.DeviceHash, &d.UserCode, &d.ClientName, &d.ClientOS, &d.ClientVersion, &d.ClientIP, &d.IntervalSeconds, &d.Scopes,
		&d.Status, &userIDNull, &tokenIDNull, &sealedExisting, &d.ConnectionSealed, &d.ConnectionLink, &poll, &d.ExpiresAt, &d.CreatedAt, &d.Refresh)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	var accountType string
	if err := tx.QueryRowContext(ctx, "SELECT account_type FROM users WHERE id = $1 AND disabled = FALSE FOR UPDATE", userID).Scan(&accountType); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		return err
	}
	if accountType != "human" {
		return ErrNotFound
	}
	var grant DeviceApproval
	if len(approval) > 0 {
		grant = approval[0]
		var active bool
		if err := tx.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM sessions WHERE token_hash = $1
			AND user_id = $2 AND expires_at > $3 AND NOT limited)`, grant.SessionHash, userID, now()).Scan(&active); err != nil {
			return err
		}
		if !active {
			return ErrNotFound
		}
	}
	token.UserID = userID
	token.CreatedBy = userID
	token.Source = "device"
	// 设备码是 Agent 终端的登录方式：签出来的令牌属于 dsh 客户端
	token.ClientKind = ClientKindDSH
	token.ClientName = d.ClientName
	token.ClientOS = d.ClientOS
	token.ClientVersion = d.ClientVersion
	token.Scopes = strings.Split(d.Scopes, ",")
	if err := createAccessToken(ctx, tx, token, tokenHash); err != nil {
		return err
	}
	if grant.Refresh != nil {
		grant.Refresh.AccessTokenID, grant.Refresh.UserID = token.ID, userID
		if err := insertRefreshToken(ctx, tx, grant.Refresh); err != nil {
			return err
		}
	}
	res, err := tx.ExecContext(ctx, `UPDATE device_codes SET status = 'approved', user_id = $1, token_id = $2, token_sealed = $3,
		connection_hash = $4, connection_sealed = $5 WHERE id = $6 AND status = 'pending'`,
		userID, token.ID, sealed, nullStr(grant.ConnectionHash), grant.ConnectionSealed, d.ID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n != 1 {
		return ErrNotFound
	}
	// 同一人同名设备再次登录：换掉旧登录的令牌，连同它们的刷新令牌一起作废
	rows, err := tx.QueryContext(ctx, `UPDATE access_tokens SET revoked_at = $1
		WHERE user_id = $2 AND client_name = $3 AND source = 'device' AND id <> $4 AND revoked_at IS NULL RETURNING id`,
		now(), userID, d.ClientName, token.ID)
	if err != nil {
		return err
	}
	var replaced []int64
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return err
		}
		replaced = append(replaced, id)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	if err := revokeRefreshTokens(ctx, tx, now(), replaced); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *Store) DenyDevice(ctx context.Context, code string) error {
	res, err := s.db.ExecContext(ctx, "UPDATE device_codes SET status = 'denied' WHERE user_code = $1 AND status = 'pending'", NormalizeUserCode(code))
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *Store) ConsumeDevice(ctx context.Context, code string) ([]byte, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var id int64
	var sealed []byte
	err = tx.QueryRowContext(ctx, "SELECT id, token_sealed FROM device_codes WHERE user_code = $1 AND status = 'approved' AND token_sealed IS NOT NULL AND expires_at > $2 FOR UPDATE",
		NormalizeUserCode(code), now()).Scan(&id, &sealed)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	res, err := tx.ExecContext(ctx, "UPDATE device_codes SET status = 'consumed', token_sealed = NULL, connection_hash = NULL, connection_sealed = NULL WHERE id = $1 AND status = 'approved'", id)
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n != 1 {
		return nil, ErrNotFound
	}
	return sealed, tx.Commit()
}

func (s *Store) DeleteExpiredDeviceCodes(ctx context.Context) (int64, error) {
	res, err := s.db.ExecContext(ctx, "DELETE FROM device_codes WHERE expires_at <= $1", now())
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}
