package config

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"strconv"
	"strings"
	"time"

	"go.uber.org/zap"
	"gorm.io/gorm"

	"nexemail/core/response"
	"nexemail/pkg/idgen"
)

// Service 封装参数与上传限制的数据访问与业务规则。
type Service struct {
	db  *gorm.DB
	log *zap.Logger // 可为空；仅用于设置页密钥解密失败的告警
}

// NewService 创建服务。
func NewService(db *gorm.DB) *Service { return &Service{db: db} }

func bad(msg string) error { return response.BadRequest("error.bad_request").WithMsg(msg) }

// validateValue 按参数类型校验值：number 必须是数字，boolean 必须是 true/false，json 必须是合法 JSON。
func validateValue(typ, v string) error {
	switch typ {
	case TypeNumber:
		if _, err := strconv.ParseFloat(strings.TrimSpace(v), 64); err != nil {
			return bad("参数值不是有效数字")
		}
	case TypeBoolean:
		if v != "true" && v != "false" {
			return bad("布尔参数值只能是 true 或 false")
		}
	case TypeJSON:
		if !json.Valid([]byte(v)) {
			return bad("参数值不是有效 JSON")
		}
	}
	return nil
}

// List 分页查询参数，按创建时间升序。
func (s *Service) List(ctx context.Context, q ListQuery, page, size int) ([]Config, int64, error) {
	db := s.db.WithContext(ctx).Model(&Config{})
	if kw := strings.ToLower(strings.TrimSpace(q.Keyword)); kw != "" {
		like := "%" + strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(kw) + "%"
		db = db.Where("LOWER(name) LIKE ? OR LOWER(config_key) LIKE ? OR LOWER(config_value) LIKE ?", like, like, like)
	}
	if q.Type != "" {
		db = db.Where("config_type IN ?", strings.Split(q.Type, ","))
	}
	switch q.IsPublic {
	case "true", "1":
		db = db.Where("is_public = ?", true)
	case "false", "0":
		db = db.Where("is_public = ?", false)
	}
	var total int64
	if err := db.Count(&total).Error; err != nil {
		return nil, 0, err
	}
	list := []Config{}
	err := db.Order("created_at, id").Offset((page - 1) * size).Limit(size).Find(&list).Error
	return list, total, err
}

// Get 读取单个参数。
func (s *Service) Get(ctx context.Context, id idgen.ID) (*Config, error) {
	var c Config
	if err := s.db.WithContext(ctx).Where("id = ?", int64(id)).First(&c).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, response.NotFound("error.not_found")
		}
		return nil, err
	}
	return &c, nil
}

func (s *Service) keyTaken(ctx context.Context, key string, exclude idgen.ID) (bool, error) {
	var n int64
	err := s.db.WithContext(ctx).Model(&Config{}).Where("config_key = ? AND id <> ?", key, int64(exclude)).Count(&n).Error
	return n > 0, err
}

// Create 新增参数。
func (s *Service) Create(ctx context.Context, in Input) (*Config, error) {
	if err := validateValue(in.Type, in.Value); err != nil {
		return nil, err
	}
	if taken, err := s.keyTaken(ctx, in.Key, 0); err != nil {
		return nil, err
	} else if taken {
		return nil, response.Conflict("error.conflict").WithMsg("参数键已存在")
	}
	c := &Config{Name: in.Name, Key: in.Key, Value: in.Value, Type: in.Type, IsPublic: in.IsPublic, Remark: in.Remark}
	return c, s.db.WithContext(ctx).Create(c).Error
}

// Update 修改参数。
func (s *Service) Update(ctx context.Context, id idgen.ID, in Input) (*Config, error) {
	if _, err := s.Get(ctx, id); err != nil {
		return nil, err
	}
	if err := validateValue(in.Type, in.Value); err != nil {
		return nil, err
	}
	if taken, err := s.keyTaken(ctx, in.Key, id); err != nil {
		return nil, err
	} else if taken {
		return nil, response.Conflict("error.conflict").WithMsg("参数键已存在")
	}
	err := s.db.WithContext(ctx).Model(&Config{}).Where("id = ?", int64(id)).Updates(map[string]any{
		"name": in.Name, "config_key": in.Key, "config_value": in.Value, "config_type": in.Type,
		"is_public": in.IsPublic, "remark": in.Remark,
	}).Error
	if err != nil {
		return nil, err
	}
	return s.Get(ctx, id)
}

// Delete 批量删除参数。
func (s *Service) Delete(ctx context.Context, ids []idgen.ID) error {
	raw := make([]int64, len(ids))
	for i, id := range ids {
		raw[i] = int64(id)
	}
	return s.db.WithContext(ctx).Where("id IN ?", raw).Delete(&Config{}).Error
}

// ---- 上传限制 ----

func (s *Service) values(ctx context.Context, keys ...string) (map[string]string, error) {
	var rows []Config
	if err := s.db.WithContext(ctx).Where("config_key IN ?", keys).Find(&rows).Error; err != nil {
		return nil, err
	}
	m := make(map[string]string, len(rows))
	for _, r := range rows {
		m[r.Key] = r.Value
	}
	return m, nil
}

// clamp 把非法（负数、NaN、Inf）限制值归零，0 表示不限制。
func clamp(f float64) float64 {
	if f < 0 || math.IsNaN(f) || math.IsInf(f, 0) {
		return 0
	}
	return f
}

func num(v string) float64 {
	f, _ := strconv.ParseFloat(strings.TrimSpace(v), 64)
	return clamp(f)
}

// Upload 读取上传限制。
func (s *Service) Upload(ctx context.Context) (*UploadSettings, error) {
	m, err := s.values(ctx, KeyUploadImage, KeyUploadVideo, KeyUploadFile, KeyUploadTypes)
	if err != nil {
		return nil, err
	}
	types := []string{}
	for _, t := range strings.Split(m[KeyUploadTypes], ",") {
		if t = strings.TrimSpace(t); t != "" {
			types = append(types, t)
		}
	}
	return &UploadSettings{MaxImageMb: num(m[KeyUploadImage]), MaxVideoMb: num(m[KeyUploadVideo]),
		MaxFileMb: num(m[KeyUploadFile]), AllowedTypes: types}, nil
}

// SaveUpload 保存上传限制，写回对应的四个参数行（缺失则补建）。
func (s *Service) SaveUpload(ctx context.Context, in UploadSettings) (*UploadSettings, error) {
	in.MaxImageMb, in.MaxVideoMb, in.MaxFileMb = clamp(in.MaxImageMb), clamp(in.MaxVideoMb), clamp(in.MaxFileMb)
	if in.AllowedTypes == nil {
		in.AllowedTypes = []string{}
	}
	items := []struct{ key, name, value, typ string }{
		{KeyUploadImage, "图片上传大小上限(MB)", strconv.FormatFloat(in.MaxImageMb, 'f', -1, 64), TypeNumber},
		{KeyUploadVideo, "视频上传大小上限(MB)", strconv.FormatFloat(in.MaxVideoMb, 'f', -1, 64), TypeNumber},
		{KeyUploadFile, "普通文件上传大小上限(MB)", strconv.FormatFloat(in.MaxFileMb, 'f', -1, 64), TypeNumber},
		{KeyUploadTypes, "允许上传的文件类型", strings.Join(in.AllowedTypes, ","), TypeString},
	}
	err := s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		for _, it := range items {
			res := tx.Model(&Config{}).Where("config_key = ?", it.key).Update("config_value", it.value)
			if res.Error != nil {
				return res.Error
			}
			if res.RowsAffected == 0 { // 没有这一行：补建（可能是值未变化，先确认是否存在）
				var n int64
				if err := tx.Model(&Config{}).Where("config_key = ?", it.key).Count(&n).Error; err != nil {
					return err
				}
				if n == 0 {
					c := &Config{Name: it.name, Key: it.key, Value: it.value, Type: it.typ, IsPublic: true}
					if err := tx.Create(c).Error; err != nil {
						return err
					}
				}
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return &in, nil
}

// seedConfig 供 Seed 使用：按 key 幂等插入。
func seedConfig(db *gorm.DB, c *Config, now time.Time) error {
	var n int64
	if err := db.Model(&Config{}).Where("config_key = ?", c.Key).Count(&n).Error; err != nil || n > 0 {
		return err
	}
	c.CreatedAt, c.UpdatedAt = now, now
	return db.Create(c).Error
}
