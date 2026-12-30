/**
 * Single module for every KB UI string (ALY-44 D-61). The app has no i18n library: one file per
 * feature under `kb-strings/`, re-exported here. A feature task edits only its own file; a test
 * asserts that the keys below equal the file list.
 */
import { attachmentsStrings } from './kb-strings/attachments'
import { createStrings } from './kb-strings/create'
import { editorStrings } from './kb-strings/editor'
import { historyStrings } from './kb-strings/history'
import { menusStrings } from './kb-strings/menus'
import { personalStrings } from './kb-strings/personal'
import { presenceStrings } from './kb-strings/presence'
import { railStrings } from './kb-strings/rail'
import { searchStrings } from './kb-strings/search'
import { shellStrings } from './kb-strings/shell'
import { sidebarStrings } from './kb-strings/sidebar'
import { trashStrings } from './kb-strings/trash'
import { treeStrings } from './kb-strings/tree'

export {
  attachmentsStrings,
  createStrings,
  editorStrings,
  historyStrings,
  menusStrings,
  personalStrings,
  presenceStrings,
  railStrings,
  searchStrings,
  shellStrings,
  sidebarStrings,
  trashStrings,
  treeStrings,
}

export const kbStrings = {
  shell: shellStrings,
  tree: treeStrings,
  editor: editorStrings,
  attachments: attachmentsStrings,
  rail: railStrings,
  menus: menusStrings,
  presence: presenceStrings,
  history: historyStrings,
  trash: trashStrings,
  search: searchStrings,
  sidebar: sidebarStrings,
  create: createStrings,
  personal: personalStrings,
} as const
