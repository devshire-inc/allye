/**
 * Page templates and the standard project structure of the knowledge base (ALY-44, D-65, D-95).
 * Templates are Markdown constants inserted client-side; the UI labels live in `kb-strings/create.ts`.
 */

export type KbTemplateId = 'meeting-notes' | 'decision-record' | 'how-to' | 'runbook'

export interface KbTemplate {
  id: KbTemplateId
  markdown: string
}

export const KB_TEMPLATES: readonly KbTemplate[] = [
  {
    id: 'meeting-notes',
    markdown: [
      '## Meeting notes',
      '',
      '**Date:** ',
      '',
      '**Attendees:** ',
      '',
      '### Agenda',
      '',
      '- ',
      '',
      '### Notes',
      '',
      '- ',
      '',
      '### Action items',
      '',
      '- [ ] ',
      '',
    ].join('\n'),
  },
  {
    id: 'decision-record',
    markdown: [
      '## Decision record',
      '',
      '**Status:** Proposed',
      '',
      '### Context',
      '',
      'What is the problem, and what forces are at play?',
      '',
      '### Decision',
      '',
      'What was decided?',
      '',
      '### Consequences',
      '',
      'What becomes easier or harder because of this decision?',
      '',
    ].join('\n'),
  },
  {
    id: 'how-to',
    markdown: [
      '## How-to',
      '',
      '### Goal',
      '',
      'What this guide helps you achieve.',
      '',
      '### Before you start',
      '',
      '- ',
      '',
      '### Steps',
      '',
      '1. ',
      '',
      '### Troubleshooting',
      '',
      '- ',
      '',
    ].join('\n'),
  },
  {
    id: 'runbook',
    markdown: [
      '## Runbook',
      '',
      '### Overview',
      '',
      'What this runbook covers and when to use it.',
      '',
      '### Procedure',
      '',
      '1. ',
      '',
      '### Rollback',
      '',
      '1. ',
      '',
      '### Escalation',
      '',
      'Who to contact when this does not work.',
      '',
    ].join('\n'),
  },
]

/**
 * Quick-capture note of the personal Inbox (AC-35). `{date}` is replaced client-side with today's
 * date formatted for the locale; the title is `Meeting – {date}` (kb-strings `personal.templateName`).
 */
export const KB_MEETING_NOTE_TEMPLATE = [
  '**Date:** {date}',
  '',
  '### Attendees',
  '',
  '- ',
  '',
  '### Agenda',
  '',
  '- ',
  '',
  '### Notes',
  '',
  '- ',
  '',
  '### Decisions',
  '',
  '- ',
  '',
  '### Action items',
  '',
  '- [ ] ',
  '',
].join('\n')

/** Top-level pages of the standard project tree (D-95), in creation order. */
export const KB_STANDARD_STRUCTURE: readonly string[] = [
  'Overview',
  'Architecture',
  'Domains',
  'Glossary',
  'Runbooks',
  'Decisions',
  'Changelog',
]
