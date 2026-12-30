/** KB `presence` copy (ALY-44.8): avatars of the other editors of the open page. Names come from members data. */
export const presenceStrings = {
  groupLabel: 'Other people editing this page',
  avatarLabel: (name: string) => `${name} is editing this page`,
  moreLabel: (count: number) => `${count} more editing`,
  more: (count: number) => `+${count}`,
} as const
