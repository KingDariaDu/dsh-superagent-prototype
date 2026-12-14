/**
 * Browser-facing model catalog projected from the live LLM registry.
 *
 * DSH 0.3.0 removed `ModelCatalog` and `modelCatalog()` from
 * `@deepseek-ai/dsh-api-session-controller`; this module restores the
 * 0.2.1 `ModelCatalog` shape and builder so the management panel keeps its
 * model picker without depending on a removed Host API.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ModelSelection } from '@deepseek-ai/dsh-agent'

/** One adapter-owned reasoning effort for an exact model route. */
export interface ModelReasoningEffort {
  readonly id: string
  readonly name: string
  readonly description?: string
}
/** Selectable reasoning metadata for one exact model route. */
export interface ModelReasoning {
  readonly efforts: readonly ModelReasoningEffort[]
  readonly defaultEffort?: string
}
/** One model displayed inside its provider group. */
export interface ModelCatalogModel {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly reasoning?: ModelReasoning
}
/** One provider and its successfully loaded model catalog. */
export interface ModelProviderGroup {
  readonly id: string
  readonly name: string
  readonly models: readonly ModelCatalogModel[]
}
/** One provider whose model catalog lookup failed. */
export interface ModelCatalogFailure {
  readonly id: string
  readonly name: string
  readonly message: string
}
/** Host-generation model catalog and the default used by unconfigured Sessions. */
export interface ModelCatalog {
  readonly default: ModelSelection
  /** Provider routes with at least one currently available catalog model. */
  readonly routableProviders: readonly string[]
  readonly groups: readonly ModelProviderGroup[]
  readonly failures: readonly ModelCatalogFailure[]
}

/** The host service that holds the profile's default model, present when `dsh-agent-default-model` is loaded. */
interface DefaultModelService {
  currentSelection(): Readonly<ModelSelection> | undefined
}
/**
 * The model a Session starts from: the profile's configured default, as 0.2.1 read it, without requiring the
 * `dsh-agent-default-model` package as a dependency. A host that loads it answers; one that does not, falls back.
 */
function configuredDefault(ctx: Context): ModelSelection | undefined {
  const service = ctx.get('agentDefaultModel') as DefaultModelService | undefined
  if (typeof service?.currentSelection !== 'function') return undefined
  try { return service.currentSelection() ?? undefined } catch { return undefined }
}

/**
 * Build the browser model catalog without requiring a Session.
 * @param ctx - Host context carrying the live LLM registry.
 * @param defaultSelection - deployment default used before a Session selects a model.
 * @returns successful non-empty provider groups and isolated provider failures.
 */
export async function buildModelCatalog(ctx: Context, defaultSelection?: ModelSelection): Promise<ModelCatalog> {
  const providers = ctx.llm.listProviders()
  const catalog = await Promise.all(providers.map(async provider => {
    try {
      const models = await ctx.llm.listModels(provider.id)
      const entries = await Promise.all(models.map(async model => {
        const resolved = await ctx.llm.resolveModelInfo(provider.id, model.id)
        const reasoning = resolved.reasoning === undefined ? undefined : {
          efforts: resolved.reasoning.efforts.map(effort => ({
            id: effort.id,
            name: effort.name,
            ...(effort.description === undefined ? {} : { description: effort.description }),
          })),
          ...(resolved.reasoning.defaultEffort === undefined ? {} : { defaultEffort: resolved.reasoning.defaultEffort }),
        }
        return {
          id: model.id,
          name: model.name,
          ...(model.description === undefined ? {} : { description: model.description }),
          ...(reasoning === undefined ? {} : { reasoning }),
        }
      }))
      return { kind: 'group' as const, group: { id: provider.id, name: provider.name, models: entries } }
    } catch (error) {
      return { kind: 'failure' as const, failure: { id: provider.id, name: provider.name,
        message: error instanceof Error ? error.message : String(error) } }
    }
  }))
  const groups = catalog.flatMap(item => item.kind === 'group' ? [item.group] : [])
    .filter(group => group.models.length > 0)
  const first = groups[0]?.models[0]
  return {
    default: defaultSelection ?? configuredDefault(ctx) ?? (first === undefined ? { provider: '', model: '' } : { provider: groups[0]!.id, model: first.id }),
    routableProviders: groups.map(group => group.id),
    groups,
    failures: catalog.flatMap(item => item.kind === 'failure' ? [item.failure] : []),
  }
}