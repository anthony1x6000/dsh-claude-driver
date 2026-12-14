// The driver's settings-page schema.
//
// The Settings -> Models page renders a provider card only for a settings
// namespace it can describe, and `dsh-settings` describes a namespace from the
// plugin's exported `Config`: it projects ONLY fields marked `.volatile()` into
// the form, and skips a plugin whose schema has no volatile field at all. So
// these three fields are the whole reason `claude-code` gets a card; the rest
// of the driver's config stays ordinary profile-patch configuration and is
// never touched by a form edit.
//
// Volatile also means "editable while the host runs": a save rewrites the
// profile patch and the field's live wrapper answers with the new value on the
// next read (see lib/volatile.js), so nothing here needs a restart.
import z from '@deepseek-ai/schemastery'

export const Config = z.object({
  // Curated model list. Unset or empty = every model the picker can discover.
  // A non-empty list is an exact allowlist: only those ids are offered, in
  // this order, and discovery stops adding the rest.
  models: z.any().volatile().description(
    'Curated Claude Code models for the picker. Unset = every model Claude Code reports. '
    + 'A non-empty list is an exact allowlist (ids or {id,name,contextWindow,...} objects), in list order.',
  ),
  autoDiscoverModels: z.boolean().volatile().description(
    'Build the model catalog from Claude Code\'s own supportedModels() list, so new releases appear without a plugin change.',
  ),
  displayName: z.string().volatile().description('Provider label shown in the model picker and the Models settings card.'),
})
