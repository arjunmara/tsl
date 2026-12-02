import type { ForwardRefExoticComponent, RefAttributes } from 'react'
import type { ResultData } from '../../../domain/graphics'
import type { TemplateDesign } from '../../../domain/templateDesign'
import { Designed } from './Designed'
import { Sample } from './Sample'

export type CustomTemplate = ForwardRefExoticComponent<{ data: ResultData } & RefAttributes<HTMLDivElement>>

/** Delivered custom Templates by the key given to `app.deliver_custom_template`. An unknown key renders as Classic. See "Custom templates" in app/README.md. */
export const customTemplates: Record<string, CustomTemplate> = { sample: Sample }

/** The Template value of a delivered key: `custom:<key>`. */
export const customValue = (key: string) => `custom:${key}` as const
/** The component of a `custom:<key>` Template value: the hand-written file when the registry has the key (it wins), else `Designed` when a stored design is attached, else none (Classic). */
export const customComponent = (template: string, design?: TemplateDesign | null): CustomTemplate | undefined =>
  !template.startsWith('custom:') ? undefined : Object.hasOwn(customTemplates, template.slice(7)) ? customTemplates[template.slice(7)] : design ? Designed : undefined
