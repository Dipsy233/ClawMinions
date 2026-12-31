import type { RuntimeEvent, RuntimeOptions } from '../types/index.js';
import type { Actor } from './actor.js';

type CatalogOptions = Pick<RuntimeOptions, 'validModels' | 'defaultModel' | 'modelHints' | 'availableSkills'>;

/** Live model/skill configuration. Runner-facing reads never expose the stored entries. */
export class RuntimeCatalog {
  private aliases?: Set<string>;
  private readonly folded = new Map<string, string>();
  private defaultModel?: string;
  private hints?: CatalogOptions['modelHints'];
  private skills?: CatalogOptions['availableSkills'];

  get validModels(): ReadonlySet<string> | undefined { return this.aliases; }
  get availableModels() { return this.aliases && [...this.aliases]; }
  get modelHints() { return this.hints && { ...this.hints }; }
  get availableSkills() { return this.skills?.map(skill => ({ ...skill })); }

  /** Omitted entries retain their value; empty collections clear it. */
  update({ validModels, defaultModel, modelHints, availableSkills }: CatalogOptions): void {
    if (validModels !== undefined) {
      this.aliases = validModels.length ? new Set(validModels) : undefined;
      this.folded.clear();
      for (const alias of validModels) {
        const key = alias.toLowerCase();
        if (!this.folded.has(key)) this.folded.set(key, alias);
      }
    }
    if (defaultModel !== undefined) this.defaultModel = defaultModel.trim() || undefined;
    if (modelHints !== undefined) this.hints = Object.keys(modelHints).length ? { ...modelHints } : undefined;
    if (availableSkills !== undefined) this.skills = availableSkills.length ? availableSkills.map(s => ({ ...s })) : undefined;
  }

  private match(model: string): string | undefined {
    return this.aliases?.has(model) ? model : this.folded.get(model.toLowerCase());
  }

  /** Hydration keeps the saved alias when no configured replacement exists. */
  restoreModel(model: string): string {
    if (!this.aliases) return model;
    const fallback = this.defaultModel && this.aliases.has(this.defaultModel) ? this.defaultModel : model;
    return this.match(model) ?? fallback;
  }

  /** Stage events until the scheduler has also committed any accompanying limits. */
  syncModels(actors: Iterable<Actor>, rootId: string, defaultModel: string, syncAllModels?: boolean): RuntimeEvent[] {
    const events: RuntimeEvent[] = [];
    for (const { minion } of actors) {
      if (minion.status === 'retired') continue;
      if (!this.aliases && syncAllModels !== true && minion.id !== rootId) continue;
      const model = this.match(minion.model) ?? defaultModel;
      if (!model || model === minion.model) continue;
      minion.model = model;
      events.push({ type: 'minion.configured', minionId: minion.id, model, data: { fields: ['model'], model } });
    }
    return events;
  }
}
