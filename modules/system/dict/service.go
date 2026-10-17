package dict

import (
	"context"
	"errors"
	"strings"

	"gorm.io/gorm"

	"nexemail/core/response"
	"nexemail/pkg/idgen"
)

// Service 封装字典的数据访问与业务规则。
type Service struct{ db *gorm.DB }

// NewService 创建服务。
func NewService(db *gorm.DB) *Service { return &Service{db: db} }

func conflict(msg string) error { return response.Conflict("error.conflict").WithMsg(msg) }
func notFound() error           { return response.NotFound("error.not_found") }

func statusOr(s string) string {
	if s == "" {
		return "1"
	}
	return s
}

func tagOr(s string) string {
	if s == "" {
		return "default"
	}
	return s
}

// filter 追加关键字（对给定列做不区分大小写的模糊匹配）与状态过滤。
func filter(q *gorm.DB, keyword, status string, cols ...string) *gorm.DB {
	if kw := strings.ToLower(strings.TrimSpace(keyword)); kw != "" {
		like := "%" + strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(kw) + "%"
		conds := make([]string, len(cols))
		args := make([]any, len(cols))
		for i, c := range cols {
			conds[i], args[i] = "LOWER("+c+") LIKE ?", like
		}
		q = q.Where(strings.Join(conds, " OR "), args...)
	}
	if status != "" {
		q = q.Where("status IN ?", strings.Split(status, ","))
	}
	return q
}

// ---- 字典类型 ----

// ListTypes 分页查询字典类型，按 sort 排序。
func (s *Service) ListTypes(ctx context.Context, q ListQuery, page, size int) ([]Type, int64, error) {
	db := filter(s.db.WithContext(ctx).Model(&Type{}), q.Keyword, q.Status, "name", "code")
	var total int64
	if err := db.Count(&total).Error; err != nil {
		return nil, 0, err
	}
	list := []Type{}
	err := db.Order("sort, id").Offset((page - 1) * size).Limit(size).Find(&list).Error
	return list, total, err
}

// GetType 读取单个字典类型。
func (s *Service) GetType(ctx context.Context, id idgen.ID) (*Type, error) {
	var t Type
	if err := s.db.WithContext(ctx).Where("id = ?", int64(id)).First(&t).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, notFound()
		}
		return nil, err
	}
	return &t, nil
}

func (s *Service) typeCodeTaken(ctx context.Context, code string, exclude idgen.ID) (bool, error) {
	var n int64
	err := s.db.WithContext(ctx).Model(&Type{}).Where("code = ? AND id <> ?", code, int64(exclude)).Count(&n).Error
	return n > 0, err
}

// CreateType 新增字典类型。
func (s *Service) CreateType(ctx context.Context, in TypeInput) (*Type, error) {
	if taken, err := s.typeCodeTaken(ctx, in.Code, 0); err != nil {
		return nil, err
	} else if taken {
		return nil, conflict("字典编码已存在")
	}
	t := &Type{Name: in.Name, Code: in.Code, Sort: in.Sort, Status: statusOr(in.Status), Remark: in.Remark}
	return t, s.db.WithContext(ctx).Create(t).Error
}

// UpdateType 修改字典类型。
func (s *Service) UpdateType(ctx context.Context, id idgen.ID, in TypeInput) (*Type, error) {
	if _, err := s.GetType(ctx, id); err != nil {
		return nil, err
	}
	if taken, err := s.typeCodeTaken(ctx, in.Code, id); err != nil {
		return nil, err
	} else if taken {
		return nil, conflict("字典编码已存在")
	}
	err := s.db.WithContext(ctx).Model(&Type{}).Where("id = ?", int64(id)).Updates(map[string]any{
		"name": in.Name, "code": in.Code, "sort": in.Sort, "status": statusOr(in.Status), "remark": in.Remark,
	}).Error
	if err != nil {
		return nil, err
	}
	return s.GetType(ctx, id)
}

// DeleteTypes 删除字典类型，并级联删除其下全部字典数据。
func (s *Service) DeleteTypes(ctx context.Context, ids []idgen.ID) error {
	raw := toInt64(ids)
	return s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		if err := tx.Where("type_id IN ?", raw).Delete(&Data{}).Error; err != nil {
			return err
		}
		return tx.Where("id IN ?", raw).Delete(&Type{}).Error
	})
}

// SortTypes 按 ids 顺序重写 sort（10、20、30…）。
func (s *Service) SortTypes(ctx context.Context, ids []idgen.ID) error {
	return sortIDs(s.db.WithContext(ctx), &Type{}, ids)
}

// ---- 字典数据 ----

// ListData 分页查询字典数据，可按 typeId / status / 关键字过滤。
func (s *Service) ListData(ctx context.Context, q ListQuery, page, size int) ([]Data, int64, error) {
	db := filter(s.db.WithContext(ctx).Model(&Data{}), q.Keyword, q.Status, "dict_label", "dict_value")
	if q.TypeID != "" {
		tid, err := idgen.Parse(q.TypeID)
		if err != nil {
			return nil, 0, response.BadRequest("error.bad_request").Wrap(err)
		}
		db = db.Where("type_id = ?", int64(tid))
	}
	var total int64
	if err := db.Count(&total).Error; err != nil {
		return nil, 0, err
	}
	list := []Data{}
	err := db.Order("sort, id").Offset((page - 1) * size).Limit(size).Find(&list).Error
	return list, total, err
}

// GetData 读取单条字典数据。
func (s *Service) GetData(ctx context.Context, id idgen.ID) (*Data, error) {
	var d Data
	if err := s.db.WithContext(ctx).Where("id = ?", int64(id)).First(&d).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, notFound()
		}
		return nil, err
	}
	return &d, nil
}

// checkData 校验所属类型存在、同类型下值唯一。
func (s *Service) checkData(ctx context.Context, in DataInput, exclude idgen.ID) error {
	if _, err := s.GetType(ctx, in.TypeID); err != nil {
		return response.BadRequest("error.bad_request").WithMsg("字典类型不存在")
	}
	var n int64
	err := s.db.WithContext(ctx).Model(&Data{}).
		Where("type_id = ? AND dict_value = ? AND id <> ?", int64(in.TypeID), in.Value, int64(exclude)).Count(&n).Error
	if err != nil {
		return err
	}
	if n > 0 {
		return conflict("字典值已存在")
	}
	return nil
}

// CreateData 新增字典数据。
func (s *Service) CreateData(ctx context.Context, in DataInput) (*Data, error) {
	if err := s.checkData(ctx, in, 0); err != nil {
		return nil, err
	}
	d := &Data{TypeID: in.TypeID, Label: in.Label, Value: in.Value, Tag: tagOr(in.Tag),
		Sort: in.Sort, Status: statusOr(in.Status), Remark: in.Remark}
	return d, s.db.WithContext(ctx).Create(d).Error
}

// UpdateData 修改字典数据。
func (s *Service) UpdateData(ctx context.Context, id idgen.ID, in DataInput) (*Data, error) {
	if _, err := s.GetData(ctx, id); err != nil {
		return nil, err
	}
	if err := s.checkData(ctx, in, id); err != nil {
		return nil, err
	}
	err := s.db.WithContext(ctx).Model(&Data{}).Where("id = ?", int64(id)).Updates(map[string]any{
		"type_id": int64(in.TypeID), "dict_label": in.Label, "dict_value": in.Value, "tag": tagOr(in.Tag),
		"sort": in.Sort, "status": statusOr(in.Status), "remark": in.Remark,
	}).Error
	if err != nil {
		return nil, err
	}
	return s.GetData(ctx, id)
}

// DeleteData 删除字典数据。
func (s *Service) DeleteData(ctx context.Context, ids []idgen.ID) error {
	return s.db.WithContext(ctx).Where("id IN ?", toInt64(ids)).Delete(&Data{}).Error
}

// SortData 按 ids 顺序重写 sort。
func (s *Service) SortData(ctx context.Context, ids []idgen.ID) error {
	return sortIDs(s.db.WithContext(ctx), &Data{}, ids)
}

// Items 返回某字典下启用的数据（前端下拉/标签渲染）；英文界面优先用 label_en。
func (s *Service) Items(ctx context.Context, code string, english bool) ([]Item, error) {
	var t Type
	err := s.db.WithContext(ctx).Where("code = ? AND status = ?", code, "1").First(&t).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return []Item{}, nil
	}
	if err != nil {
		return nil, err
	}
	var rows []Data
	if err := s.db.WithContext(ctx).Where("type_id = ? AND status = ?", int64(t.ID), "1").Order("sort, id").Find(&rows).Error; err != nil {
		return nil, err
	}
	out := make([]Item, 0, len(rows))
	for _, r := range rows {
		label := r.Label
		if english && r.LabelEn != "" {
			label = r.LabelEn
		}
		out = append(out, Item{Value: r.Value, Label: label, Tag: r.Tag})
	}
	return out, nil
}

func toInt64(ids []idgen.ID) []int64 {
	out := make([]int64, len(ids))
	for i, id := range ids {
		out[i] = int64(id)
	}
	return out
}

// sortIDs 在事务里把 ids 依次改为 sort=10、20、30…
func sortIDs(db *gorm.DB, model any, ids []idgen.ID) error {
	return db.Transaction(func(tx *gorm.DB) error {
		for i, id := range ids {
			if err := tx.Model(model).Where("id = ?", int64(id)).Update("sort", (i+1)*10).Error; err != nil {
				return err
			}
		}
		return nil
	})
}
