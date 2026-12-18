/**
 * Provider / model / reasoning-effort picker.
 *
 * It edits one `ModelSnapshot` through a patch callback and never talks to the
 * API itself, so the chat header, the settings page, and the first-run setup
 * card all render exactly the same control. The model list the Host reports is
 * the only source of truth: no provider is invented in the browser.
 */
import type { ChangeEvent, ReactElement } from 'react'
import type { ModelInfo, ModelSnapshot } from '../types'

/** Props of {@link ModelPicker}. */
export interface ModelPickerProps {
  /** Current selection; `undefined` or partial before the first load. */
  readonly value: ModelSnapshot | undefined
  /** Models the Host reports as configured. */
  readonly models: readonly ModelInfo[]
  /** Receives the smallest patch that expresses the user's choice. */
  readonly onChange: (patch: Partial<ModelSnapshot>) => void
  /** Disable every select while a save is in flight. */
  readonly disabled?: boolean
  /** Hide the visible labels; each select keeps its `aria-label`. */
  readonly dense?: boolean
}

/** One provider row, in the order the Host listed it. */
interface ProviderOption {
  readonly provider: string
  readonly providerName: string
}

/** Pick the reasoning effort a fresh selection should start from. */
function defaultEffort(model: ModelInfo | undefined): string | undefined {
  if (model === undefined) return undefined
  return model.efforts.find(effort => effort.default === true)?.id ?? model.efforts[0]?.id
}

/** Collapse the flat model list into one row per provider. */
function providerOptions(models: readonly ModelInfo[]): ProviderOption[] {
  const seen = new Map<string, string>()
  for (const model of models) {
    if (!seen.has(model.provider)) seen.set(model.provider, model.providerName)
  }
  return [...seen].map(([provider, providerName]) => ({ provider, providerName }))
}

/**
 * Render the three selects that make up one model choice.
 *
 * @param props - current value, the available models, and the patch callback.
 * @returns the picker element.
 */
export function ModelPicker(props: ModelPickerProps): ReactElement {
  const providers = providerOptions(props.models)
  const provider = props.value?.provider ?? providers[0]?.provider ?? ''
  const providerModels = props.models.filter(model => model.provider === provider)
  const selected = providerModels.find(model => model.id === props.value?.model) ?? providerModels[0]
  const efforts = selected?.efforts ?? []
  const effort = props.value?.reasoningEffort ?? ''
  const dense = props.dense === true

  /** Switching provider picks its first model and that model's default effort. */
  const handleProvider = (event: ChangeEvent<HTMLSelectElement>): void => {
    const nextProvider = event.target.value
    const first = props.models.find(model => model.provider === nextProvider)
    props.onChange({
      provider: nextProvider,
      model: first?.id ?? '',
      reasoningEffort: defaultEffort(first),
    })
  }

  /** Switching model keeps the provider but restarts from that model's effort. */
  const handleModel = (event: ChangeEvent<HTMLSelectElement>): void => {
    const nextModel = providerModels.find(model => model.id === event.target.value)
    props.onChange({
      provider: nextModel?.provider ?? provider,
      model: nextModel?.id ?? '',
      reasoningEffort: defaultEffort(nextModel),
    })
  }

  /** The empty effort option means "let the provider decide". */
  const handleEffort = (event: ChangeEvent<HTMLSelectElement>): void => {
    props.onChange({
      reasoningEffort: event.target.value === '' ? undefined : event.target.value,
    })
  }

  return (
    <div className={dense ? 'picker picker-dense' : 'picker'}>
      <label className="picker-field">
        {dense ? null : <span className="picker-label">服务商</span>}
        <select
          className="select"
          aria-label="服务商"
          value={provider}
          disabled={props.disabled === true || providers.length === 0}
          onChange={handleProvider}
        >
          {providers.length === 0 ? <option value="">无可用服务商</option> : null}
          {providers.map(item => (
            <option key={item.provider} value={item.provider}>{item.providerName}</option>
          ))}
        </select>
      </label>

      <label className="picker-field">
        {dense ? null : <span className="picker-label">模型</span>}
        <select
          className="select"
          aria-label="模型"
          value={selected?.id ?? ''}
          disabled={props.disabled === true || providerModels.length === 0}
          onChange={handleModel}
        >
          {providerModels.length === 0 ? <option value="">无可用模型</option> : null}
          {providerModels.map(model => (
            <option key={model.id} value={model.id}>{model.name}</option>
          ))}
        </select>
      </label>

      <label className="picker-field">
        {dense ? null : <span className="picker-label">思考深度</span>}
        <select
          className="select"
          aria-label="思考深度"
          value={effort}
          disabled={props.disabled === true || efforts.length === 0}
          onChange={handleEffort}
        >
          <option value="">默认</option>
          {efforts.map(item => (
            <option key={item.id} value={item.id}>{item.name}</option>
          ))}
        </select>
      </label>
    </div>
  )
}
