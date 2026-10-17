package recycle

import (
	"context"
	"errors"
	"strings"
	"time"

	"gorm.io/gorm"

	"nexemail/core/response"
	"nexemail/modules/internal/recbin"
	"nexemail/pkg/idgen"
)

// Service 是回收站的业务层。
type Service struct{ db *gorm.DB }

// Item 与前端 RecycleItem 一致。
type Item struct {
	ID        idgen.ID  `json:"id"`
	Type      string    `json:"type"`
	Name      string    `json:"name"`
	DeletedBy string    `json:"deletedBy"`
	DeletedAt time.Time `json:"deletedAt"`
}

// List 按删除时间倒序。
func (s *Service) List(ctx context.Context, typ, keyword string, page, size int) ([]Item, int64, error) {
	tx := s.db.WithContext(ctx).Model(&recbin.Entry{})
	if typ != "" {
		tx = tx.Where("type = ?", typ)
	}
	if keyword != "" {
		r := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)
		tx = tx.Where("name LIKE ?", "%"+r.Replace(keyword)+"%")
	}
	tx = tx.Session(&gorm.Session{})
	var total int64
	if err := tx.Count(&total).Error; err != nil {
		return nil, 0, err
	}
	var rows []recbin.Entry
	if err := tx.Order("deleted_at DESC").Offset((page - 1) * size).Limit(size).Find(&rows).Error; err != nil {
		return nil, 0, err
	}
	out := make([]Item, len(rows))
	for i, e := range rows {
		out[i] = Item{ID: e.ID, Type: e.Type, Name: e.Name, DeletedBy: e.DeletedBy, DeletedAt: e.DeletedAt}
	}
	return out, total, nil
}

func (s *Service) entry(ctx context.Context, id idgen.ID) (*recbin.Entry, string, error) {
	var e recbin.Entry
	if err := s.db.WithContext(ctx).First(&e, "id = ?", int64(id)).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, "", response.NotFound("error.not_found")
		}
		return nil, "", err
	}
	table, ok := recbin.Tables[e.Type]
	if !ok {
		return nil, "", response.BadRequest("error.bad_request").WithMsg("该类型暂不支持还原或彻底删除")
	}
	return &e, table, nil
}

// Restore 还原：清掉源表的 deleted_at，并移出回收站。
// 原生 SQL 不经过租户 scope，所以显式带 tenant_id（取回收记录自己的租户）。
func (s *Service) Restore(ctx context.Context, id idgen.ID) error {
	e, table, err := s.entry(ctx, id)
	if err != nil {
		return err
	}
	return s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		res := tx.Exec("UPDATE "+table+" SET deleted_at = NULL WHERE id = ? AND tenant_id = ?", int64(e.RefID), int64(e.TenantID))
		if res.Error != nil {
			// 多半是唯一约束冲突（同名用户已被重新创建）
			return response.Conflict("error.bad_request").WithMsg("还原失败，可能与现有数据重复").Wrap(res.Error)
		}
		return tx.Delete(&recbin.Entry{}, "id = ?", int64(e.ID)).Error
	})
}

// Purge 彻底删除：真正删掉源表的行（只删仍处于软删除状态的），并移出回收站。
func (s *Service) Purge(ctx context.Context, id idgen.ID) error {
	e, table, err := s.entry(ctx, id)
	if err != nil {
		return err
	}
	return s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		ref, tid := int64(e.RefID), int64(e.TenantID)
		if e.Type == recbin.TypeNotice { // 公告的发布对象与已读记录一并清理
			for _, t := range []string{"sys_notice_target", "sys_notice_read"} {
				if err := tx.Exec("DELETE FROM "+t+" WHERE notice_id = ?", ref).Error; err != nil {
					return err
				}
			}
		}
		if err := tx.Exec("DELETE FROM "+table+" WHERE id = ? AND tenant_id = ? AND deleted_at IS NOT NULL", ref, tid).Error; err != nil {
			return err
		}
		return tx.Delete(&recbin.Entry{}, "id = ?", int64(e.ID)).Error
	})
}
