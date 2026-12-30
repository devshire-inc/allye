// Mermaid view copy that lib/kb-strings does not carry (the KB strings own the labels of the diagram source,
// the preview, the placeholder and the code / preview toggle). English, like the rest of the v2 KB copy.
export const mermaidViewStrings = {
  empty: "The diagram is empty.",
  tooLarge: (max: number) => `The diagram is too large (maximum ${max} characters).`,
  failed: "The diagram could not be rendered.",
  showCode: "Code",
  showPreview: "Preview",
  split: "Split",
  templatesLabel: "Start from a template",
} as const;
