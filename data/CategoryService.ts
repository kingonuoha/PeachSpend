import {
  CATEGORY_COLOR_PALETTE, DEFAULT_CATEGORY_ICON,
} from './CategoryContracts';
import type {
  CategoryCreateInput, CategoryMutationResult, CategoryPort, CategoryRecord, CategoryUpdateInput,
} from './CategoryContracts';

// The one slug rule for a category. Every character that is not a lowercase
// letter or a digit becomes a single hyphen, and leading or trailing hyphens are
// dropped, so "Food & Drink", "food  drink" and "Food and Drink" cannot produce an
// identifier with a symbol or a double separator in it. A title made only of
// symbols yields an empty slug, which every caller treats as invalid rather than
// writing a row with no usable id.
export function slugifyCategoryTitle(title: string): string {
  return title.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

// A slug that is already taken gets a numeric suffix rather than failing the
// insert with a duplicate primary key. The suffix is the smallest free integer,
// so creating the same title twice in a row lands on -2, not on a random id.
export function uniqueCategoryId(base: string, existing: Iterable<string>): string {
  const taken = new Set(existing);
  if (!taken.has(base)) return base;
  for (let suffix = 2; suffix < 1000; suffix += 1) {
    const candidate = `${base}-${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
  throw new RangeError(`Category id space is exhausted for ${base}`);
}

export function toCategoryRecord(row: { id: string; title: string; icon_name: string; color: string; is_default?: number }): CategoryRecord {
  return { id: row.id, title: row.title, iconName: row.icon_name, color: row.color, isDefault: row.is_default === 1 };
}

// The sole category writer (FR-16.2). Every create/edit path, including the
// data-layer import auto-provisioning, goes through this class so no second
// writer and no divergent slug rule can exist.
export class CategoryService {
  constructor(private readonly port: CategoryPort) {}

  async list(): Promise<CategoryRecord[]> {
    const rows = await this.port.getCategories();
    return rows.map(toCategoryRecord);
  }

  async create(input: CategoryCreateInput): Promise<CategoryMutationResult> {
    const title = input.title.trim();
    if (!title) return { status: 'invalid', field: 'title', reason: 'empty' };
    const id = slugifyCategoryTitle(title);
    // A title made only of symbols has no usable identifier, so it is refused with
    // the same invalid result as a blank one instead of reaching the writer.
    if (!id) return { status: 'invalid', field: 'title', reason: 'empty' };
    const existing = await this.port.getCategories();
    if (existing.some(category => category.id === id)) return { status: 'duplicate', id };
    const createdId = await this.port.addCategory(title, input.iconName, input.color);
    return { status: 'saved', category: { id: createdId, title, iconName: input.iconName, color: input.color, isDefault: false } };
  }

  async update(input: CategoryUpdateInput): Promise<CategoryMutationResult> {
    const existing = await this.port.getCategories();
    const current = existing.find(category => category.id === input.id);
    if (!current) return { status: 'not_found', id: input.id };
    const title = input.title?.trim() ?? current.title;
    if (!title) return { status: 'invalid', field: 'title', reason: 'empty' };
    const nextTitle = input.title !== undefined ? title : current.title;
    if (nextTitle !== current.title) await this.port.renameCategory(input.id, nextTitle);
    if (input.color !== undefined && input.color !== current.color) await this.port.updateCategoryColor(input.id, input.color);
    if (input.iconName !== undefined && input.iconName !== current.icon_name) await this.port.updateCategoryIcon(input.id, input.iconName);
    return {
      status: 'saved',
      category: {
        id: input.id,
        title: nextTitle,
        iconName: input.iconName ?? current.icon_name,
        color: input.color ?? current.color,
        isDefault: current.is_default === 1,
      },
    };
  }

  // Import provisioning (FR-16.2, FR-12.2): missing category names are created
  // through the same writer so a CSV cannot introduce a category the S-16 rules
  // would reject. Existing names are left untouched and no duplicate is created.
  async ensure(names: string[]): Promise<string[]> {
    const existing = await this.port.getCategories();
    const known = new Set(existing.map(category => category.id));
    const created: string[] = [];
    let colorIndex = existing.length;
    for (const name of names) {
      const title = name.trim();
      if (!title) continue;
      const id = slugifyCategoryTitle(title);
      // A name with no usable identifier is skipped, never written with a blank id.
      if (!id) continue;
      if (known.has(id)) continue;
      const color = CATEGORY_COLOR_PALETTE[colorIndex % CATEGORY_COLOR_PALETTE.length];
      const humanTitle = title.charAt(0).toUpperCase() + title.slice(1);
      const createdId = await this.port.addCategory(humanTitle, DEFAULT_CATEGORY_ICON, color);
      known.add(createdId);
      created.push(createdId);
      colorIndex += 1;
    }
    return created;
  }
}
