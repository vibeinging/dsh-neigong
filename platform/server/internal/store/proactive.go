package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
)

var ErrConflict = errors.New("conflict")

const (
	ProactiveTriggerHeartbeat = "heartbeat"
	ProactiveTriggerCron      = "cron"
	ProactiveTriggerWebhook   = "webhook"

	ProactiveScopeOrg      = "org"
	ProactiveScopePersonal = "personal"

	ProactiveDeliveryImmediate = "immediate"
	ProactiveDeliveryBriefing  = "morning_briefing"

	ProactiveSilenceActionable = "actionable_only"
	ProactiveSilenceAlways     = "always_notify"

	ProactivePriorityP0 = "p0"
	ProactivePriorityP1 = "p1"
	ProactivePriorityP2 = "p2"

	ProactiveApprovalAlwaysConfirm = "always_confirm"
	ProactiveApprovalLowRiskAuto   = "low_risk_auto"

	ProactiveStatusActive           = "active"
	ProactiveStatusPaused           = "paused"
	ProactiveStatusPausedOffboarded = "paused_offboarded"
	ProactiveStatusPausedBudget     = "paused_budget"
	ProactiveStatusPausedFatigue    = "paused_fatigue"

	ProactiveSourceSchedule = "schedule"
	ProactiveSourceWebhook  = "webhook"
	ProactiveSourceDryRun   = "dry_run"
	ProactiveSourceManual   = "manual"

	ProactiveRunRunning           = "running"
	ProactiveRunNoAction          = "no_action"
	ProactiveRunNotified          = "notified"
	ProactiveRunPendingWrite      = "pending_write"
	ProactiveRunFailed            = "failed"
	ProactiveRunSkippedQuiet      = "skipped_quiet"
	ProactiveRunSkippedBudget     = "skipped_budget"
	ProactiveRunSkippedOffboarded = "skipped_offboarded"
	ProactiveRunSkippedCooldown   = "skipped_cooldown"

	ProactiveActionPending    = "pending"
	ProactiveActionProcessing = "processing"
	ProactiveActionExecuted   = "executed"
	ProactiveActionRejected   = "rejected"
	ProactiveActionFailed     = "failed"
)

type ProactiveTask struct {
	ID                  int64           `json:"id"`
	Slug                string          `json:"slug"`
	Scope               string          `json:"scope"`
	Title               string          `json:"title"`
	Description         string          `json:"description"`
	TriggerKind         string          `json:"trigger_kind"`
	CronExpr            string          `json:"cron_expr"`
	Timezone            string          `json:"timezone"`
	IntervalSec         int             `json:"interval_sec"`
	WebhookSecretEnc    []byte          `json:"-"`
	WebhookSecretHash   string          `json:"-"`
	WebhookSecretHint   string          `json:"webhook_secret_hint,omitempty"`
	RunAsUserID         int64           `json:"run_as_user_id"`
	AppSlug             string          `json:"app_slug"`
	SourceSkillSlug     string          `json:"source_skill_slug"`
	ModelName           string          `json:"model_name"`
	PromptTemplate      string          `json:"prompt_template"`
	SilenceMode         string          `json:"silence_mode"`
	DeliveryMode        string          `json:"delivery_mode"`
	BriefingHour        int             `json:"briefing_hour"`
	Priority            string          `json:"priority"`
	ApprovalPolicy      string          `json:"approval_policy"`
	ActiveHoursJSON     json.RawMessage `json:"active_hours"`
	CooldownSec         int             `json:"cooldown_sec"`
	AllowWriteDraft     bool            `json:"allow_write_draft"`
	TargetChannelID     *int64          `json:"target_channel_id,omitempty"`
	TargetChatType      string          `json:"target_chat_type"`
	TargetExternalID    string          `json:"target_external_id"`
	MaxTokensPerRun     int             `json:"max_tokens_per_run"`
	MonthlyFenLimit     int64           `json:"monthly_fen_limit"`
	AutoPauseFailures   int             `json:"auto_pause_failures"`
	AutoPauseUnread     int             `json:"auto_pause_unread"`
	ConsecutiveFailures int             `json:"consecutive_failures"`
	UnreadStreak        int             `json:"unread_streak"`
	Status              string          `json:"status"`
	PausedReason        string          `json:"paused_reason,omitempty"`
	NextRunAt           *time.Time      `json:"next_run_at,omitempty"`
	LastRunAt           *time.Time      `json:"last_run_at,omitempty"`
	LastNotifiedAt      *time.Time      `json:"last_notified_at,omitempty"`
	LastFingerprint     string          `json:"last_fingerprint,omitempty"`
	CreatedBy           *int64          `json:"created_by,omitempty"`
	CreatedAt           time.Time       `json:"created_at"`
	UpdatedAt           time.Time       `json:"updated_at"`
}

type ProactiveRun struct {
	ID                   int64           `json:"id"`
	TaskID               int64           `json:"task_id"`
	DeliveryKey          string          `json:"delivery_key,omitempty"`
	TriggerSource        string          `json:"trigger_source"`
	OwnerInstance        string          `json:"owner_instance,omitempty"`
	HeartbeatAt          *time.Time      `json:"heartbeat_at,omitempty"`
	Status               string          `json:"status"`
	Fingerprint          string          `json:"fingerprint,omitempty"`
	Summary              string          `json:"summary"`
	CardPayloadJSON      json.RawMessage `json:"card_payload"`
	PendingActionIDsJSON json.RawMessage `json:"pending_action_ids"`
	PromptTokens         int             `json:"prompt_tokens"`
	CompletionTokens     int             `json:"completion_tokens"`
	CostFen              int64           `json:"cost_fen"`
	DurationMs           int             `json:"duration_ms"`
	ErrorText            string          `json:"error_text,omitempty"`
	StartedAt            time.Time       `json:"started_at"`
	FinishedAt           *time.Time      `json:"finished_at,omitempty"`
}

type ProactiveState struct {
	TaskID         int64           `json:"task_id"`
	StateKey       string          `json:"state_key"`
	StateJSON      json.RawMessage `json:"state"`
	Fingerprint    string          `json:"fingerprint"`
	LastNotifiedAt *time.Time      `json:"last_notified_at,omitempty"`
	UpdatedAt      time.Time       `json:"updated_at"`
}

type ProactivePendingAction struct {
	ID                string          `json:"id"`
	TaskID            int64           `json:"task_id"`
	RunID             *int64          `json:"run_id,omitempty"`
	UserID            int64           `json:"user_id"`
	AssetID           int64           `json:"asset_id"`
	AssetSlug         string          `json:"asset_slug"`
	AssetTitle        string          `json:"asset_title"`
	ToolName          string          `json:"tool_name"`
	ToolDesc          string          `json:"tool_desc"`
	ArgsJSON          json.RawMessage `json:"args"`
	ArgsHash          string          `json:"-"`
	Preview           string          `json:"preview"`
	IMPendingActionID string          `json:"im_pending_action_id,omitempty"`
	Status            string          `json:"status"`
	ResultText        string          `json:"result_text"`
	CreatedAt         time.Time       `json:"created_at"`
	ExpiresAt         time.Time       `json:"expires_at"`
	DecidedAt         *time.Time      `json:"decided_at,omitempty"`
}

const proactiveTaskCols = `
	id, slug, scope, title, description, trigger_kind, cron_expr, timezone, interval_sec,
	webhook_secret_enc, webhook_secret_hash, webhook_secret_hint,
	run_as_user_id, app_slug, source_skill_slug, model_name, prompt_template,
	silence_mode, delivery_mode, briefing_hour, priority, approval_policy, active_hours_json, cooldown_sec, allow_write_draft,
	target_channel_id, target_chat_type, target_external_id,
	max_tokens_per_run, monthly_fen_limit, auto_pause_failures, auto_pause_unread,
	consecutive_failures, unread_streak, status, paused_reason,
	next_run_at, last_run_at, last_notified_at, last_fingerprint,
	created_by, created_at, updated_at`

func normalizeJSONObject(raw json.RawMessage, fallback string) string {
	s := strings.TrimSpace(string(raw))
	if s == "" {
		return fallback
	}
	return s
}

func scanProactiveTask(row interface{ Scan(...any) error }) (*ProactiveTask, error) {
	var t ProactiveTask
	var activeRaw []byte
	var chID, createdBy sql.NullInt64
	var nextRun, lastRun, lastNotified sql.NullTime
	if err := row.Scan(
		&t.ID, &t.Slug, &t.Scope, &t.Title, &t.Description, &t.TriggerKind, &t.CronExpr, &t.Timezone, &t.IntervalSec,
		&t.WebhookSecretEnc, &t.WebhookSecretHash, &t.WebhookSecretHint,
		&t.RunAsUserID, &t.AppSlug, &t.SourceSkillSlug, &t.ModelName, &t.PromptTemplate,
		&t.SilenceMode, &t.DeliveryMode, &t.BriefingHour, &t.Priority, &t.ApprovalPolicy, &activeRaw, &t.CooldownSec, &t.AllowWriteDraft,
		&chID, &t.TargetChatType, &t.TargetExternalID,
		&t.MaxTokensPerRun, &t.MonthlyFenLimit, &t.AutoPauseFailures, &t.AutoPauseUnread,
		&t.ConsecutiveFailures, &t.UnreadStreak, &t.Status, &t.PausedReason,
		&nextRun, &lastRun, &lastNotified, &t.LastFingerprint,
		&createdBy, &t.CreatedAt, &t.UpdatedAt,
	); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, err
	}
	if len(activeRaw) == 0 {
		t.ActiveHoursJSON = json.RawMessage(`{}`)
	} else {
		t.ActiveHoursJSON = json.RawMessage(activeRaw)
	}
	if chID.Valid {
		v := chID.Int64
		t.TargetChannelID = &v
	}
	if createdBy.Valid {
		v := createdBy.Int64
		t.CreatedBy = &v
	}
	if nextRun.Valid {
		tm := nextRun.Time
		t.NextRunAt = &tm
	}
	if lastRun.Valid {
		tm := lastRun.Time
		t.LastRunAt = &tm
	}
	if lastNotified.Valid {
		tm := lastNotified.Time
		t.LastNotifiedAt = &tm
	}
	return &t, nil
}

func isPGUniqueViolation(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == "23505"
}

func (s *Store) CreateProactiveTask(ctx context.Context, t *ProactiveTask) error {
	nowTime := now()
	if t.Scope == "" {
		t.Scope = ProactiveScopeOrg
	}
	if t.Timezone == "" {
		t.Timezone = "Asia/Shanghai"
	}
	if t.SilenceMode == "" {
		t.SilenceMode = ProactiveSilenceActionable
	}
	if t.DeliveryMode == "" {
		t.DeliveryMode = ProactiveDeliveryImmediate
	}
	if t.BriefingHour <= 0 && t.DeliveryMode == ProactiveDeliveryBriefing && t.BriefingHour != 0 {
		t.BriefingHour = 9
	}
	if t.DeliveryMode == ProactiveDeliveryImmediate && t.BriefingHour == 0 {
		t.BriefingHour = 9
	}
	if t.Priority == "" {
		t.Priority = ProactivePriorityP1
	}
	if t.ApprovalPolicy == "" {
		t.ApprovalPolicy = ProactiveApprovalAlwaysConfirm
	}
	if t.TargetChatType == "" {
		t.TargetChatType = "single"
	}
	if t.Status == "" {
		t.Status = ProactiveStatusActive
	}
	activeStr := normalizeJSONObject(t.ActiveHoursJSON, `{"start":"08:30","end":"20:30","weekdays":[1,2,3,4,5]}`)
	secEnc := t.WebhookSecretEnc
	if secEnc == nil {
		secEnc = []byte{}
	}

	err := s.db.QueryRowContext(ctx, `
		INSERT INTO proactive_tasks (
			slug, scope, title, description, trigger_kind, cron_expr, timezone, interval_sec,
			webhook_secret_enc, webhook_secret_hash, webhook_secret_hint,
			run_as_user_id, app_slug, source_skill_slug, model_name, prompt_template,
			silence_mode, delivery_mode, briefing_hour, priority, approval_policy, active_hours_json, cooldown_sec, allow_write_draft,
			target_channel_id, target_chat_type, target_external_id,
			max_tokens_per_run, monthly_fen_limit, auto_pause_failures, auto_pause_unread,
			status, paused_reason, next_run_at, created_by, created_at, updated_at
		) VALUES (
			$1, $2, $3, $4, $5, $6, $7, $8,
			$9, $10, $11,
			$12, $13, $14, $15, $16,
			$17, $18, $19, $20, $21, $22::jsonb, $23, $24,
			$25, $26, $27,
			$28, $29, $30, $31,
			$32, $33, $34, $35, $36, $36
		) RETURNING id
	`, t.Slug, t.Scope, t.Title, t.Description, t.TriggerKind, t.CronExpr, t.Timezone, t.IntervalSec,
		secEnc, t.WebhookSecretHash, t.WebhookSecretHint,
		t.RunAsUserID, t.AppSlug, t.SourceSkillSlug, t.ModelName, t.PromptTemplate,
		t.SilenceMode, t.DeliveryMode, t.BriefingHour, t.Priority, t.ApprovalPolicy, activeStr, t.CooldownSec, t.AllowWriteDraft,
		t.TargetChannelID, t.TargetChatType, t.TargetExternalID,
		t.MaxTokensPerRun, t.MonthlyFenLimit, t.AutoPauseFailures, t.AutoPauseUnread,
		t.Status, t.PausedReason, t.NextRunAt, t.CreatedBy, nowTime,
	).Scan(&t.ID)
	if isPGUniqueViolation(err) {
		return ErrExists
	}
	t.CreatedAt = nowTime
	t.UpdatedAt = nowTime
	return err
}

func (s *Store) GetProactiveTask(ctx context.Context, id int64) (*ProactiveTask, error) {
	return scanProactiveTask(s.db.QueryRowContext(ctx, `SELECT `+proactiveTaskCols+` FROM proactive_tasks WHERE id = $1`, id))
}

func (s *Store) GetProactiveTaskBySlug(ctx context.Context, slug string) (*ProactiveTask, error) {
	return scanProactiveTask(s.db.QueryRowContext(ctx, `SELECT `+proactiveTaskCols+` FROM proactive_tasks WHERE slug = $1`, slug))
}

func (s *Store) ListProactiveTasks(ctx context.Context) ([]*ProactiveTask, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT `+proactiveTaskCols+` FROM proactive_tasks ORDER BY id DESC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*ProactiveTask{}
	for rows.Next() {
		t, err := scanProactiveTask(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

func (s *Store) ListProactiveTasksByOwner(ctx context.Context, userID int64, scope string) ([]*ProactiveTask, error) {
	where := "run_as_user_id = $1"
	args := []any{userID}
	if scope != "" {
		where += " AND scope = $2"
		args = append(args, scope)
	}
	rows, err := s.db.QueryContext(ctx, `SELECT `+proactiveTaskCols+` FROM proactive_tasks WHERE `+where+` ORDER BY id DESC`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*ProactiveTask{}
	for rows.Next() {
		t, err := scanProactiveTask(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

func (s *Store) CountPersonalProactiveTasks(ctx context.Context, userID int64) (int, error) {
	var cnt int
	err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM proactive_tasks WHERE run_as_user_id = $1 AND scope = 'personal'`, userID).Scan(&cnt)
	return cnt, err
}

func (s *Store) UpdateProactiveTask(ctx context.Context, t *ProactiveTask) error {
	t.UpdatedAt = now()
	if t.Scope == "" {
		t.Scope = ProactiveScopeOrg
	}
	if t.DeliveryMode == "" {
		t.DeliveryMode = ProactiveDeliveryImmediate
	}
	activeStr := normalizeJSONObject(t.ActiveHoursJSON, `{}`)
	secEnc := t.WebhookSecretEnc
	if secEnc == nil {
		secEnc = []byte{}
	}
	res, err := s.db.ExecContext(ctx, `
		UPDATE proactive_tasks SET
			scope = $2, title = $3, description = $4, trigger_kind = $5, cron_expr = $6, timezone = $7, interval_sec = $8,
			webhook_secret_enc = $9, webhook_secret_hash = $10, webhook_secret_hint = $11,
			run_as_user_id = $12, app_slug = $13, source_skill_slug = $14, model_name = $15, prompt_template = $16,
			silence_mode = $17, delivery_mode = $18, briefing_hour = $19, priority = $20, approval_policy = $21, active_hours_json = $22::jsonb, cooldown_sec = $23,
			allow_write_draft = $24, target_channel_id = $25, target_chat_type = $26, target_external_id = $27,
			max_tokens_per_run = $28, monthly_fen_limit = $29, auto_pause_failures = $30, auto_pause_unread = $31,
			status = $32, paused_reason = $33, next_run_at = $34, updated_at = $35
		WHERE id = $1
	`, t.ID, t.Scope, t.Title, t.Description, t.TriggerKind, t.CronExpr, t.Timezone, t.IntervalSec,
		secEnc, t.WebhookSecretHash, t.WebhookSecretHint,
		t.RunAsUserID, t.AppSlug, t.SourceSkillSlug, t.ModelName, t.PromptTemplate,
		t.SilenceMode, t.DeliveryMode, t.BriefingHour, t.Priority, t.ApprovalPolicy, activeStr, t.CooldownSec,
		t.AllowWriteDraft, t.TargetChannelID, t.TargetChatType, t.TargetExternalID,
		t.MaxTokensPerRun, t.MonthlyFenLimit, t.AutoPauseFailures, t.AutoPauseUnread,
		t.Status, t.PausedReason, t.NextRunAt, t.UpdatedAt)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *Store) DeleteProactiveTask(ctx context.Context, id int64) error {
	res, err := s.db.ExecContext(ctx, `DELETE FROM proactive_tasks WHERE id = $1`, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

// ClaimDueProactiveTasks 在事务级行锁（SKIP LOCKED）下抢占到期任务并暂时后移 next_run_at 租约窗口，避免多实例重复触发。
func (s *Store) ClaimDueProactiveTasks(ctx context.Context, limit int, at time.Time, leaseDuration time.Duration) ([]*ProactiveTask, error) {
	if limit <= 0 {
		limit = 10
	}
	if leaseDuration <= 0 {
		leaseDuration = 5 * time.Minute
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	rows, err := tx.QueryContext(ctx, `
		SELECT `+proactiveTaskCols+`
		FROM proactive_tasks
		WHERE status = 'active'
		  AND trigger_kind IN ('cron', 'heartbeat')
		  AND next_run_at IS NOT NULL
		  AND next_run_at <= $1
		ORDER BY next_run_at ASC
		LIMIT $2
		FOR UPDATE SKIP LOCKED
	`, at, limit)
	if err != nil {
		return nil, err
	}
	tasks := []*ProactiveTask{}
	for rows.Next() {
		t, err := scanProactiveTask(rows)
		if err != nil {
			rows.Close()
			return nil, err
		}
		tasks = append(tasks, t)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, err
	}
	rows.Close()

	leaseUntil := at.Add(leaseDuration)
	for _, t := range tasks {
		if _, err := tx.ExecContext(ctx, `UPDATE proactive_tasks SET next_run_at = $2, updated_at = $3 WHERE id = $1`, t.ID, leaseUntil, at); err != nil {
			return nil, err
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return tasks, nil
}

func (s *Store) PauseProactiveTask(ctx context.Context, taskID int64, status, reason string) error {
	_, err := s.db.ExecContext(ctx, `
		UPDATE proactive_tasks SET status = $2, paused_reason = $3, updated_at = $4 WHERE id = $1
	`, taskID, status, reason, now())
	return err
}

func (s *Store) ResetProactiveUnreadStreak(ctx context.Context, taskID int64) error {
	_, err := s.db.ExecContext(ctx, `UPDATE proactive_tasks SET unread_streak = 0, updated_at = $2 WHERE id = $1`, taskID, now())
	return err
}

type ProactiveTaskRunOutcome struct {
	TaskID               int64
	NextRunAt            *time.Time
	LastRunAt            time.Time
	Notified             bool
	LastNotifiedAt       *time.Time
	Fingerprint          string
	ConsecutiveFailures  int
	UnreadStreak         int
	StatusOverride       string
	PausedReasonOverride string
}

func (s *Store) UpdateProactiveTaskAfterRun(ctx context.Context, out ProactiveTaskRunOutcome) error {
	t := now()
	var err error
	if out.StatusOverride != "" {
		_, err = s.db.ExecContext(ctx, `
			UPDATE proactive_tasks SET
				next_run_at = $2, last_run_at = $3,
				last_notified_at = COALESCE($4, last_notified_at),
				last_fingerprint = CASE WHEN $5 <> '' THEN $5 ELSE last_fingerprint END,
				consecutive_failures = $6, unread_streak = $7,
				status = $8, paused_reason = $9, updated_at = $10
			WHERE id = $1
		`, out.TaskID, out.NextRunAt, out.LastRunAt, out.LastNotifiedAt, out.Fingerprint,
			out.ConsecutiveFailures, out.UnreadStreak, out.StatusOverride, out.PausedReasonOverride, t)
	} else {
		_, err = s.db.ExecContext(ctx, `
			UPDATE proactive_tasks SET
				next_run_at = $2, last_run_at = $3,
				last_notified_at = COALESCE($4, last_notified_at),
				last_fingerprint = CASE WHEN $5 <> '' THEN $5 ELSE last_fingerprint END,
				consecutive_failures = $6, unread_streak = $7, updated_at = $8
			WHERE id = $1
		`, out.TaskID, out.NextRunAt, out.LastRunAt, out.LastNotifiedAt, out.Fingerprint,
			out.ConsecutiveFailures, out.UnreadStreak, t)
	}
	return err
}

// StartProactiveRun 插入运行记录（running 状态）。当 delivery_key 重复时返回 ErrConflict。
func (s *Store) StartProactiveRun(ctx context.Context, r *ProactiveRun) error {
	t := now()
	if r.StartedAt.IsZero() {
		r.StartedAt = t
	}
	if r.Status == "" {
		r.Status = ProactiveRunRunning
	}
	cardStr := normalizeJSONObject(r.CardPayloadJSON, `{}`)
	pendingStr := normalizeJSONObject(r.PendingActionIDsJSON, `[]`)
	err := s.db.QueryRowContext(ctx, `
		INSERT INTO proactive_runs (
			task_id, delivery_key, trigger_source, owner_instance, heartbeat_at,
			status, fingerprint, summary, card_payload_json, pending_action_ids_json,
			started_at
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11)
		RETURNING id
	`, r.TaskID, strings.TrimSpace(r.DeliveryKey), r.TriggerSource, r.OwnerInstance, t,
		r.Status, r.Fingerprint, r.Summary, cardStr, pendingStr, r.StartedAt).Scan(&r.ID)
	if isPGUniqueViolation(err) {
		return ErrConflict
	}
	return err
}

func (s *Store) TouchProactiveRunHeartbeat(ctx context.Context, runID int64) error {
	_, err := s.db.ExecContext(ctx, `UPDATE proactive_runs SET heartbeat_at = $2 WHERE id = $1 AND status = 'running'`, runID, now())
	return err
}

func (s *Store) FinishProactiveRun(ctx context.Context, r *ProactiveRun) error {
	t := now()
	r.FinishedAt = &t
	cardStr := normalizeJSONObject(r.CardPayloadJSON, `{}`)
	pendingStr := normalizeJSONObject(r.PendingActionIDsJSON, `[]`)
	_, err := s.db.ExecContext(ctx, `
		UPDATE proactive_runs SET
			status = $2, fingerprint = $3, summary = $4,
			card_payload_json = $5::jsonb, pending_action_ids_json = $6::jsonb,
			prompt_tokens = $7, completion_tokens = $8, cost_fen = $9,
			duration_ms = $10, error_text = $11, finished_at = $12
		WHERE id = $1
	`, r.ID, r.Status, r.Fingerprint, r.Summary, cardStr, pendingStr,
		r.PromptTokens, r.CompletionTokens, r.CostFen, r.DurationMs, r.ErrorText, t)
	return err
}

// FailStaleProactiveRuns 回收崩溃实例遗留的孤儿 running 记录。
func (s *Store) FailStaleProactiveRuns(ctx context.Context, maxAge time.Duration) (int64, error) {
	t := now()
	res, err := s.db.ExecContext(ctx, `
		UPDATE proactive_runs
		SET status = 'failed', error_text = '实例重启或超时，任务被自动回收', finished_at = $1
		WHERE status = 'running' AND COALESCE(heartbeat_at, started_at) < $2
	`, t, t.Add(-maxAge))
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

func scanProactiveRun(row interface{ Scan(...any) error }) (*ProactiveRun, error) {
	var r ProactiveRun
	var cardRaw, pendingRaw []byte
	var hb, fin sql.NullTime
	if err := row.Scan(
		&r.ID, &r.TaskID, &r.DeliveryKey, &r.TriggerSource, &r.OwnerInstance, &hb,
		&r.Status, &r.Fingerprint, &r.Summary, &cardRaw, &pendingRaw,
		&r.PromptTokens, &r.CompletionTokens, &r.CostFen, &r.DurationMs, &r.ErrorText,
		&r.StartedAt, &fin,
	); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, err
	}
	r.CardPayloadJSON = json.RawMessage(cardRaw)
	r.PendingActionIDsJSON = json.RawMessage(pendingRaw)
	if hb.Valid {
		tm := hb.Time
		r.HeartbeatAt = &tm
	}
	if fin.Valid {
		tm := fin.Time
		r.FinishedAt = &tm
	}
	return &r, nil
}

func (s *Store) ListProactiveRuns(ctx context.Context, taskID int64, limit int) ([]*ProactiveRun, error) {
	if limit <= 0 {
		limit = 30
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, task_id, delivery_key, trigger_source, owner_instance, heartbeat_at,
		       status, fingerprint, summary, card_payload_json, pending_action_ids_json,
		       prompt_tokens, completion_tokens, cost_fen, duration_ms, error_text,
		       started_at, finished_at
		FROM proactive_runs
		WHERE task_id = $1
		ORDER BY started_at DESC, id DESC
		LIMIT $2
	`, taskID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*ProactiveRun{}
	for rows.Next() {
		r, err := scanProactiveRun(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

func (s *Store) ListRecentProactiveFindings(ctx context.Context, userID int64, limit int) ([]*ProactiveRun, error) {
	if limit <= 0 {
		limit = 20
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT r.id, r.task_id, r.delivery_key, r.trigger_source, r.owner_instance, r.heartbeat_at,
		       r.status, r.fingerprint, r.summary, r.card_payload_json, r.pending_action_ids_json,
		       r.prompt_tokens, r.completion_tokens, r.cost_fen, r.duration_ms, r.error_text,
		       r.started_at, r.finished_at
		FROM proactive_runs r
		JOIN proactive_tasks t ON t.id = r.task_id
		WHERE t.run_as_user_id = $1 AND r.status IN ('notified', 'pending_write')
		ORDER BY r.started_at DESC, r.id DESC
		LIMIT $2
	`, userID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*ProactiveRun{}
	for rows.Next() {
		r, err := scanProactiveRun(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

func (s *Store) MonthCostFenByProactiveTask(ctx context.Context, taskID int64) (int64, error) {
	var total int64
	err := s.db.QueryRowContext(ctx, `
		SELECT COALESCE(SUM(cost_fen), 0)
		FROM proactive_runs
		WHERE task_id = $1 AND started_at >= $2
	`, taskID, MonthStart(now())).Scan(&total)
	return total, err
}

func (s *Store) ListProactiveStates(ctx context.Context, taskID int64, limit int) ([]ProactiveState, error) {
	if limit <= 0 {
		limit = 20
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT task_id, state_key, state_json, fingerprint, last_notified_at, updated_at
		FROM proactive_state
		WHERE task_id = $1
		ORDER BY updated_at DESC
		LIMIT $2
	`, taskID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []ProactiveState{}
	for rows.Next() {
		var st ProactiveState
		var stateRaw []byte
		var ln sql.NullTime
		if err := rows.Scan(&st.TaskID, &st.StateKey, &stateRaw, &st.Fingerprint, &ln, &st.UpdatedAt); err != nil {
			return nil, err
		}
		st.StateJSON = json.RawMessage(stateRaw)
		if ln.Valid {
			tm := ln.Time
			st.LastNotifiedAt = &tm
		}
		out = append(out, st)
	}
	return out, rows.Err()
}

func (s *Store) UpsertProactiveState(ctx context.Context, st ProactiveState) error {
	t := now()
	stateStr := normalizeJSONObject(st.StateJSON, `{}`)
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO proactive_state (task_id, state_key, state_json, fingerprint, last_notified_at, updated_at)
		VALUES ($1, $2, $3::jsonb, $4, $5, $6)
		ON CONFLICT (task_id, state_key) DO UPDATE SET
			state_json = EXCLUDED.state_json,
			fingerprint = EXCLUDED.fingerprint,
			last_notified_at = COALESCE(EXCLUDED.last_notified_at, proactive_state.last_notified_at),
			updated_at = EXCLUDED.updated_at
	`, st.TaskID, st.StateKey, stateStr, st.Fingerprint, st.LastNotifiedAt, t)
	return err
}

const proactivePendingCols = `
	id, task_id, run_id, user_id, asset_id, asset_slug, asset_title, tool_name, tool_desc,
	args_json, args_hash, preview, im_pending_action_id, status, result_text, created_at, expires_at, decided_at`

func scanProactivePendingAction(row interface{ Scan(...any) error }) (*ProactivePendingAction, error) {
	var a ProactivePendingAction
	var runID sql.NullInt64
	var argsRaw []byte
	var decided sql.NullTime
	if err := row.Scan(
		&a.ID, &a.TaskID, &runID, &a.UserID, &a.AssetID, &a.AssetSlug, &a.AssetTitle, &a.ToolName, &a.ToolDesc,
		&argsRaw, &a.ArgsHash, &a.Preview, &a.IMPendingActionID, &a.Status, &a.ResultText, &a.CreatedAt, &a.ExpiresAt, &decided,
	); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, err
	}
	if runID.Valid {
		v := runID.Int64
		a.RunID = &v
	}
	a.ArgsJSON = json.RawMessage(argsRaw)
	if decided.Valid {
		tm := decided.Time
		a.DecidedAt = &tm
	}
	return &a, nil
}

func (s *Store) CreateProactivePendingAction(ctx context.Context, a *ProactivePendingAction) error {
	a.CreatedAt = now()
	if a.Status == "" {
		a.Status = ProactiveActionPending
	}
	argsStr := normalizeJSONObject(a.ArgsJSON, `{}`)
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO proactive_pending_actions (
			id, task_id, run_id, user_id, asset_id, asset_slug, asset_title, tool_name, tool_desc,
			args_json, args_hash, preview, im_pending_action_id, status, created_at, expires_at
		) VALUES (
			$1, $2, $3, $4, $5, $6, $7, $8, $9,
			$10::jsonb, $11, $12, $13, $14, $15, $16
		)
	`, a.ID, a.TaskID, a.RunID, a.UserID, a.AssetID, a.AssetSlug, a.AssetTitle, a.ToolName, a.ToolDesc,
		argsStr, a.ArgsHash, a.Preview, a.IMPendingActionID, a.Status, a.CreatedAt, a.ExpiresAt)
	return err
}

func (s *Store) GetProactivePendingAction(ctx context.Context, id string) (*ProactivePendingAction, error) {
	return scanProactivePendingAction(s.db.QueryRowContext(ctx,
		`SELECT `+proactivePendingCols+` FROM proactive_pending_actions WHERE id = $1`, id))
}

func (s *Store) ListProactivePendingActions(ctx context.Context, userID int64, status string, limit int) ([]*ProactivePendingAction, error) {
	if limit <= 0 {
		limit = 50
	}
	where := "user_id = $1"
	args := []any{userID}
	if status != "" {
		args = append(args, status)
		where += fmt.Sprintf(" AND status = $%d", len(args))
	}
	args = append(args, limit)
	rows, err := s.db.QueryContext(ctx, fmt.Sprintf(`
		SELECT %s FROM proactive_pending_actions WHERE %s ORDER BY created_at DESC LIMIT $%d
	`, proactivePendingCols, where, len(args)), args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*ProactivePendingAction{}
	for rows.Next() {
		a, err := scanProactivePendingAction(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, a)
	}
	return out, rows.Err()
}

func (s *Store) ClaimProactivePendingAction(ctx context.Context, id string, userID int64) (*ProactivePendingAction, error) {
	t := now()
	return scanProactivePendingAction(s.db.QueryRowContext(ctx, `
		UPDATE proactive_pending_actions
		SET status = 'processing', decided_at = $3
		WHERE id = $1 AND user_id = $2 AND status = 'pending' AND expires_at > $3
		RETURNING `+proactivePendingCols, id, userID, t))
}

func (s *Store) RejectProactivePendingAction(ctx context.Context, id string, userID int64, reason string) (*ProactivePendingAction, error) {
	t := now()
	return scanProactivePendingAction(s.db.QueryRowContext(ctx, `
		UPDATE proactive_pending_actions
		SET status = 'rejected', result_text = $4, decided_at = $3
		WHERE id = $1 AND user_id = $2 AND status = 'pending' AND expires_at > $3
		RETURNING `+proactivePendingCols, id, userID, t, reason))
}

func (s *Store) FinishProactivePendingAction(ctx context.Context, id, status, resultText string) error {
	_, err := s.db.ExecContext(ctx, `
		UPDATE proactive_pending_actions
		SET status = $2, result_text = $3, decided_at = COALESCE(decided_at, $4)
		WHERE id = $1
	`, id, status, resultText, now())
	return err
}

// SyncProactivePendingActionByIM 在 IM 卡片或短码确认/拒绝后同步更新主动任务待确认单并返回关联 task_id。
func (s *Store) SyncProactivePendingActionByIM(ctx context.Context, imActionID, status, resultText string) (int64, error) {
	if strings.TrimSpace(imActionID) == "" {
		return 0, nil
	}
	var taskID int64
	err := s.db.QueryRowContext(ctx, `
		UPDATE proactive_pending_actions
		SET status = $2, result_text = $3, decided_at = COALESCE(decided_at, $4)
		WHERE im_pending_action_id = $1
		RETURNING task_id
	`, imActionID, status, resultText, now()).Scan(&taskID)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, nil
	}
	return taskID, err
}

// ---- 晨报聚合条目（Morning Briefing Digest） ----

type ProactiveDigestItem struct {
	ID               int64      `json:"id"`
	UserID           int64      `json:"user_id"`
	TaskID           int64      `json:"task_id"`
	RunID            *int64     `json:"run_id,omitempty"`
	Priority         string     `json:"priority"`
	Title            string     `json:"title"`
	Summary          string     `json:"summary"`
	Fingerprint      string     `json:"fingerprint,omitempty"`
	BriefingHour     int        `json:"briefing_hour"`
	Timezone         string     `json:"timezone"`
	TargetChannelID  *int64     `json:"target_channel_id,omitempty"`
	TargetExternalID string     `json:"target_external_id,omitempty"`
	DeliveredAt      *time.Time `json:"delivered_at,omitempty"`
	CreatedAt        time.Time  `json:"created_at"`
}

const proactiveDigestCols = `
	id, user_id, task_id, run_id, priority, title, summary, fingerprint,
	briefing_hour, timezone, target_channel_id, target_external_id, delivered_at, created_at`

func scanProactiveDigestItem(row interface{ Scan(...any) error }) (*ProactiveDigestItem, error) {
	var d ProactiveDigestItem
	var runID, chID sql.NullInt64
	var delAt sql.NullTime
	if err := row.Scan(
		&d.ID, &d.UserID, &d.TaskID, &runID, &d.Priority, &d.Title, &d.Summary, &d.Fingerprint,
		&d.BriefingHour, &d.Timezone, &chID, &d.TargetExternalID, &delAt, &d.CreatedAt,
	); err != nil {
		return nil, err
	}
	if runID.Valid {
		v := runID.Int64
		d.RunID = &v
	}
	if chID.Valid {
		v := chID.Int64
		d.TargetChannelID = &v
	}
	if delAt.Valid {
		tm := delAt.Time
		d.DeliveredAt = &tm
	}
	return &d, nil
}

func (s *Store) InsertProactiveDigestItem(ctx context.Context, d *ProactiveDigestItem) error {
	d.CreatedAt = now()
	if d.Timezone == "" {
		d.Timezone = "Asia/Shanghai"
	}
	if d.Priority == "" {
		d.Priority = ProactivePriorityP1
	}
	return s.db.QueryRowContext(ctx, `
		INSERT INTO proactive_digest_items (
			user_id, task_id, run_id, priority, title, summary, fingerprint,
			briefing_hour, timezone, target_channel_id, target_external_id, created_at
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
		RETURNING id
	`, d.UserID, d.TaskID, d.RunID, d.Priority, d.Title, d.Summary, d.Fingerprint,
		d.BriefingHour, d.Timezone, d.TargetChannelID, d.TargetExternalID, d.CreatedAt).Scan(&d.ID)
}

func (s *Store) ListUndeliveredProactiveDigestItems(ctx context.Context, limit int) ([]*ProactiveDigestItem, error) {
	if limit <= 0 {
		limit = 200
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT `+proactiveDigestCols+`
		FROM proactive_digest_items
		WHERE delivered_at IS NULL
		ORDER BY user_id ASC, created_at ASC, id ASC
		LIMIT $1
	`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*ProactiveDigestItem{}
	for rows.Next() {
		d, err := scanProactiveDigestItem(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, d)
	}
	return out, rows.Err()
}

func (s *Store) ListRecentProactiveDigestItemsByUser(ctx context.Context, userID int64, limit int) ([]*ProactiveDigestItem, error) {
	if limit <= 0 {
		limit = 30
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT `+proactiveDigestCols+`
		FROM proactive_digest_items
		WHERE user_id = $1
		ORDER BY created_at DESC, id DESC
		LIMIT $2
	`, userID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*ProactiveDigestItem{}
	for rows.Next() {
		d, err := scanProactiveDigestItem(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, d)
	}
	return out, rows.Err()
}

func (s *Store) MarkProactiveDigestItemsDelivered(ctx context.Context, ids []int64) error {
	if len(ids) == 0 {
		return nil
	}
	t := now()
	_, err := s.db.ExecContext(ctx, `
		UPDATE proactive_digest_items SET delivered_at = $2 WHERE id = ANY($1)
	`, ids, t)
	return err
}
