import type { AnyExtension } from "@tiptap/core";
import type { ComponentType } from "react";

import { DEFAULT_EDITOR_PRESET, type EditorPresetName } from "../presets";
import type { EditorImages, EditorServices } from "../types";

import { EditorMenus, type EditorMenusProps } from "../menus";
import { KbEditorMenus } from "../menus/KbEditorMenus";

import { baseExtensions } from "./base";
import { kbExtensions } from "./kb";

// Preset registry (ALY-73.14; D-07). A preset is a builder of the TipTap extension list from the injected services
// and the placeholder, plus the component that mounts its menus next to the content (the Editor's `menus` prop
// replaces it); the kb preset (ALY-73.18) is the second entry. The union is additive: the type check below fails if a name in
// presets.ts has no entry here, or the other way round.
export interface PresetDefinition {
  extensions: (services: EditorServices, placeholder?: string, images?: EditorImages) => AnyExtension[];
  /** Menus mounted by default (slash, bubble, block handle and menu, floating controls). */
  Menus: ComponentType<EditorMenusProps>;
}

export const PRESETS = {
  base: { extensions: baseExtensions, Menus: EditorMenus },
  kb: { extensions: kbExtensions, Menus: KbEditorMenus },
} satisfies Record<EditorPresetName, PresetDefinition>;

type RegistryNames = keyof typeof PRESETS;
const registryCoversNames: [EditorPresetName] extends [RegistryNames] ? ([RegistryNames] extends [EditorPresetName] ? true : never) : never = true;
void registryCoversNames;

/** The extension list of a preset; an unknown name falls back to the default preset. */
export function extensionsForPreset(
  name: EditorPresetName,
  services: EditorServices = {},
  placeholder?: string,
  images: EditorImages = "strict",
): AnyExtension[] {
  const preset = (PRESETS as Record<string, PresetDefinition>)[name] ?? PRESETS[DEFAULT_EDITOR_PRESET];
  return preset.extensions(services, placeholder, images);
}

/** The default menus component of a preset; an unknown name falls back to the default preset. */
export function menusForPreset(name: EditorPresetName): ComponentType<EditorMenusProps> {
  return ((PRESETS as Record<string, PresetDefinition>)[name] ?? PRESETS[DEFAULT_EDITOR_PRESET]).Menus;
}
