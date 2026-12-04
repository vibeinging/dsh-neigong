package store

import (
	"context"
	"regexp"
	"strings"
	"time"
)

// Feedback 是一次 👍👎：asset_id 为 0 表示不针对具体应用。
type Feedback struct {
	ID         int64     `json:"id"`
	UserID     int64     `json:"user_id"`
	AssetID    int64     `json:"asset_id"`
	SessionRef string    `json:"session_ref"`
	MessageRef string    `json:"message_ref"`
	Vote       int       `json:"vote"` // 1 | -1
	Note       string    `json:"note"`
	CreatedAt  time.Time `json:"created_at"`
}

func (s *Store) RecordFeedback(ctx context.Context, f *Feedback) error {
	_, err := s.db.ExecContext(ctx,
		"INSERT INTO feedback (user_id, asset_id, session_ref, message_ref, vote, note, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)",
		f.UserID, f.AssetID, f.SessionRef, f.MessageRef, f.Vote, f.Note, now())
	return err
}

// FeedbackNote 是员工从客户端「用户 → 意见反馈」提交的自由文本（vote=0 复用 feedback 表，
// 与按回答的 👍👎 区分；asset_id 为 0 表示不针对具体应用）。
type FeedbackNote struct {
	ID        int64     `json:"id"`
	Username  string    `json:"username"`
	AssetSlug string    `json:"app"`
	Note      string    `json:"note"`
	CreatedAt time.Time `json:"created_at"`
}

func (s *Store) RecordFeedbackNote(ctx context.Context, userID, assetID int64, note string) error {
	_, err := s.db.ExecContext(ctx,
		"INSERT INTO feedback (user_id, asset_id, vote, note, created_at) VALUES ($1, $2, 0, $3, $4)",
		userID, assetID, note, now())
	return err
}

// ListFeedbackNotes 按时间倒序列出自由文本反馈，带提交人用户名与应用 slug。
func (s *Store) ListFeedbackNotes(ctx context.Context, limit int) ([]*FeedbackNote, error) {
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	rows, err := s.db.QueryContext(ctx,
		"SELECT f.id, u.username, COALESCE(a.slug, ''), f.note, f.created_at FROM feedback f "+
			"JOIN users u ON u.id = f.user_id LEFT JOIN assets a ON a.id = f.asset_id "+
			"WHERE f.vote = 0 ORDER BY f.id DESC LIMIT $1", limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []*FeedbackNote
	for rows.Next() {
		n := &FeedbackNote{}
		if err := rows.Scan(&n.ID, &n.Username, &n.AssetSlug, &n.Note, &n.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, n)
	}
	return out, rows.Err()
}

// FeedbackStats 是应用的反馈汇总；days 是趋势窗口的天数。
type FeedbackStats struct {
	Up    int `json:"up"`
	Down  int `json:"down"`
	Up30d int `json:"up_30d"`
}

func (s *Store) FeedbackStats(ctx context.Context, assetID int64) (*FeedbackStats, error) {
	out := &FeedbackStats{}
	row := s.db.QueryRowContext(ctx,
		`SELECT COALESCE(SUM(CASE WHEN vote > 0 THEN 1 ELSE 0 END), 0),
		        COALESCE(SUM(CASE WHEN vote < 0 THEN 1 ELSE 0 END), 0),
		        COALESCE(SUM(CASE WHEN vote > 0 AND created_at >= $1 THEN 1 ELSE 0 END), 0)
		 FROM feedback WHERE asset_id = $2`, now().AddDate(0, 0, -30), assetID)
	if err := row.Scan(&out.Up, &out.Down, &out.Up30d); err != nil {
		return nil, err
	}
	return out, nil
}

// Unanswered 是一个「答不上来」的聚合：signal 为 thumbs_down | tool_error。
type Unanswered struct {
	ID       int64     `json:"id"`
	AssetID  int64     `json:"asset_id"`
	Signal   string    `json:"signal"`
	Question string    `json:"question"`
	Count    int64     `json:"count"`
	LastAt   time.Time `json:"last_at"`
}

var unansweredSpace = regexp.MustCompile(`\s+`)

// RecordUnanswered 归一化问题文本后合并计数；问题只留前 160 字。
func (s *Store) RecordUnanswered(ctx context.Context, assetID int64, signal, question string) error {
	question = unansweredSpace.ReplaceAllString(strings.ToLower(strings.TrimSpace(question)), " ")
	if question == "" {
		return nil
	}
	if len([]rune(question)) > 160 {
		question = truncateRunes(question, 160)
	}
	_, err := s.db.ExecContext(ctx,
		"INSERT INTO unanswered (asset_id, signal, question, count, last_at) VALUES ($1, $2, $3, 1, $4)"+
			" ON CONFLICT (asset_id, signal, question) DO UPDATE SET count = unanswered.count + 1, last_at = EXCLUDED.last_at",
		assetID, signal, question, now())
	return err
}

// UnansweredFor 列出应用的待办问题，按最近出现排序；limit <= 0 时给 10。
func (s *Store) UnansweredFor(ctx context.Context, assetID int64, limit int) ([]*Unanswered, error) {
	if limit <= 0 {
		limit = 10
	}
	rows, err := s.db.QueryContext(ctx,
		"SELECT id, asset_id, signal, question, count, last_at FROM unanswered WHERE asset_id = $1 ORDER BY last_at DESC LIMIT $2",
		assetID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []*Unanswered
	for rows.Next() {
		u := &Unanswered{}
		if err := rows.Scan(&u.ID, &u.AssetID, &u.Signal, &u.Question, &u.Count, &u.LastAt); err != nil {
			return nil, err
		}
		out = append(out, u)
	}
	return out, rows.Err()
}

// UserAssetUsage 是某员工 from 以来每个资产的使用次数。
func (s *Store) UserAssetUsage(ctx context.Context, userID int64, from time.Time) (map[int64]int64, error) {
	rows, err := s.db.QueryContext(ctx,
		"SELECT asset_id, COUNT(*) FROM asset_usage WHERE user_id = $1 AND created_at >= $2 GROUP BY asset_id", userID, from)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[int64]int64{}
	for rows.Next() {
		var id, n int64
		if err := rows.Scan(&id, &n); err != nil {
			return nil, err
		}
		out[id] = n
	}
	return out, rows.Err()
}
