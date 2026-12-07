package api

import (
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"
)

// 标准 5 段 Cron 解析与静默时段（ActiveHours）判断，零外部依赖。

type cronMatcher struct {
	mins   [60]bool
	hours  [24]bool
	doms   [32]bool // 1..31
	months [13]bool // 1..12
	dows   [7]bool  // 0=Sun..6=Sat
	domAny bool
	dowAny bool
}

func parseCronField(field string, minVal, maxVal int, mapSevenToZero bool) ([]bool, bool, error) {
	field = strings.TrimSpace(field)
	if field == "" {
		return nil, false, errors.New("Cron 字段不能为空")
	}
	size := maxVal + 1
	bits := make([]bool, size)
	isWildcard := field == "*"

	parts := strings.Split(field, ",")
	for _, part := range parts {
		part = strings.TrimSpace(part)
		if part == "" {
			return nil, false, fmt.Errorf("无效 Cron 片段：%q", field)
		}
		step := 1
		rangePart := part
		if strings.Contains(part, "/") {
			sp := strings.SplitN(part, "/", 2)
			if len(sp) != 2 {
				return nil, false, fmt.Errorf("无效步长：%q", part)
			}
			n, err := strconv.Atoi(strings.TrimSpace(sp[1]))
			if err != nil || n <= 0 {
				return nil, false, fmt.Errorf("无效步长值：%q", sp[1])
			}
			step = n
			rangePart = strings.TrimSpace(sp[0])
		}

		start, end := minVal, maxVal
		if rangePart != "*" {
			if strings.Contains(rangePart, "-") {
				bounds := strings.SplitN(rangePart, "-", 2)
				if len(bounds) != 2 {
					return nil, false, fmt.Errorf("无效范围：%q", rangePart)
				}
				lo, err1 := strconv.Atoi(strings.TrimSpace(bounds[0]))
				hi, err2 := strconv.Atoi(strings.TrimSpace(bounds[1]))
				if err1 != nil || err2 != nil {
					return nil, false, fmt.Errorf("无效范围数字：%q", rangePart)
				}
				start, end = lo, hi
			} else {
				v, err := strconv.Atoi(rangePart)
				if err != nil {
					return nil, false, fmt.Errorf("无效数字：%q", rangePart)
				}
				start, end = v, v
				if step > 1 {
					end = maxVal
				}
			}
		}

		upperAllowed := maxVal
		if mapSevenToZero && maxVal < 7 {
			upperAllowed = 7
		}
		if start < minVal || end > upperAllowed || start > end {
			return nil, false, fmt.Errorf("Cron 值 %d-%d 超出允许范围 [%d,%d]", start, end, minVal, upperAllowed)
		}
		for v := start; v <= end; v += step {
			idx := v
			if mapSevenToZero && idx == 7 {
				idx = 0
			}
			bits[idx] = true
		}
	}
	return bits, isWildcard, nil
}

func parseCronExpr(expr string) (*cronMatcher, error) {
	fields := strings.Fields(strings.TrimSpace(expr))
	if len(fields) != 5 {
		return nil, fmt.Errorf("Cron 表达式必须为 5 段（分 时 日 月 周），当前：%q", expr)
	}
	mins, _, err := parseCronField(fields[0], 0, 59, false)
	if err != nil {
		return nil, err
	}
	hours, _, err := parseCronField(fields[1], 0, 23, false)
	if err != nil {
		return nil, err
	}
	doms, domAny, err := parseCronField(fields[2], 1, 31, false)
	if err != nil {
		return nil, err
	}
	months, _, err := parseCronField(fields[3], 1, 12, false)
	if err != nil {
		return nil, err
	}
	dows, dowAny, err := parseCronField(fields[4], 0, 6, true)
	if err != nil {
		return nil, err
	}

	var m cronMatcher
	copy(m.mins[:], mins)
	copy(m.hours[:], hours)
	copy(m.doms[:], doms)
	copy(m.months[:], months)
	copy(m.dows[:], dows)
	m.domAny = domAny
	m.dowAny = dowAny
	return &m, nil
}

func (m *cronMatcher) matches(t time.Time) bool {
	if !m.months[int(t.Month())] || !m.hours[t.Hour()] || !m.mins[t.Minute()] {
		return false
	}
	domOK := m.doms[t.Day()]
	dowOK := m.dows[int(t.Weekday())]
	if !m.domAny && !m.dowAny {
		return domOK || dowOK
	}
	return domOK && dowOK
}

func loadLocationOrDefault(tz string) (*time.Location, error) {
	tz = strings.TrimSpace(tz)
	if tz == "" {
		tz = "Asia/Shanghai"
	}
	loc, err := time.LoadLocation(tz)
	if err != nil {
		return nil, fmt.Errorf("无效时区 %q：%w", tz, err)
	}
	return loc, nil
}

// NextCronTime 返回 after 之后下一次满足 Cron 表达式与时区的时间点（UTC）。
func NextCronTime(expr, tz string, after time.Time) (time.Time, error) {
	m, err := parseCronExpr(expr)
	if err != nil {
		return time.Time{}, err
	}
	loc, err := loadLocationOrDefault(tz)
	if err != nil {
		return time.Time{}, err
	}
	cur := after.In(loc).Truncate(time.Minute).Add(time.Minute)
	// 最长向前搜索 400 天（576,000 分钟）
	for i := 0; i < 400*24*60; i++ {
		if m.matches(cur) {
			return cur.UTC(), nil
		}
		cur = cur.Add(time.Minute)
	}
	return time.Time{}, errors.New("未来 400 天内没有匹配该 Cron 的时间点")
}

// ValidateCronAndTimezone 校验 Cron 表达式与 IANA 时区。
func ValidateCronAndTimezone(expr, tz string) error {
	if _, err := parseCronExpr(expr); err != nil {
		return err
	}
	_, err := loadLocationOrDefault(tz)
	return err
}

type activeHoursConfig struct {
	Start    string `json:"start"`
	End      string `json:"end"`
	Weekdays []int  `json:"weekdays"`
}

func parseHHMM(s string) (int, bool) {
	parts := strings.SplitN(strings.TrimSpace(s), ":", 2)
	if len(parts) != 2 {
		return 0, false
	}
	h, err1 := strconv.Atoi(parts[0])
	m, err2 := strconv.Atoi(parts[1])
	if err1 != nil || err2 != nil || h < 0 || h > 23 || m < 0 || m > 59 {
		return 0, false
	}
	return h*60 + m, true
}

// InActiveHours 判断指定时刻 t 是否处于允许打扰窗口；配置为空或解析失败时默认放行。
func InActiveHours(activeJSON json.RawMessage, tz string, t time.Time) bool {
	if len(activeJSON) == 0 {
		return true
	}
	var cfg activeHoursConfig
	if err := json.Unmarshal(activeJSON, &cfg); err != nil {
		return true
	}
	loc, err := loadLocationOrDefault(tz)
	if err != nil {
		loc = time.FixedZone("Asia/Shanghai", 8*3600)
	}
	lt := t.In(loc)
	if len(cfg.Weekdays) > 0 {
		wd := int(lt.Weekday())
		okDay := false
		for _, w := range cfg.Weekdays {
			if w == 7 {
				w = 0
			}
			if w == wd {
				okDay = true
				break
			}
		}
		if !okDay {
			return false
		}
	}
	startMin, okStart := parseHHMM(cfg.Start)
	endMin, okEnd := parseHHMM(cfg.End)
	if !okStart || !okEnd {
		return true
	}
	curMin := lt.Hour()*60 + lt.Minute()
	if startMin <= endMin {
		return curMin >= startMin && curMin <= endMin
	}
	// 支持跨午夜窗口（如 22:00 ~ 06:00）
	return curMin >= startMin || curMin <= endMin
}
