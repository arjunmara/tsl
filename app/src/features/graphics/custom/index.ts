import type { ForwardRefExoticComponent, RefAttributes } from 'react'
import type { ResultData } from '../../../domain/graphics'
import { Sample } from './Sample'

export type CustomTemplate = ForwardRefExoticComponent<{ data: ResultData } & RefAttributes<HTMLDivElement>>

/** Delivered custom Templates by the key given to `app.deliver_custom_template`. An unknown key renders as Classic. See "Custom templates" in app/README.md. */
export const customTemplates: Record<string, CustomTemplate> = { sample: Sample }

/** The Template value of a delivered key: `custom:<key>`. */
export const customValue = (key: string) => `custom:${key}` as const
/** The registered component of a `custom:<key>` Template value, if there is one. */
export const customComponent = (template: string): CustomTemplate | undefined =>
  template.startsWith('custom:') ? Object.hasOwn(customTemplates, template.slice(7)) ? customTemplates[template.slice(7)] : undefined : undefined
