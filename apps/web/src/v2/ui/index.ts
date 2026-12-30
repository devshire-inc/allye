// @v2/ui public surface (ALY-69.9, AC-12, D-08): the only module screens and patterns import from.
// Internals (cn, focus, button-variants, overlay-classes, use-virtual-rows, confirm-context, the
// notify/to-user-error helpers beyond toUserError, isNotFoundError and notifyError) are deliberately not exported.
// User-facing errors go through notifyError / toUserError, even though `toast` is re-exported for
// success / info flows.
// Every runtime export here needs a test file and a gallery entry (__tests__/definition-of-done.test.ts).
export { Avatar } from "./Avatar";
export type { AvatarProps } from "./Avatar";
export { Badge } from "./Badge";
export type { BadgeProps } from "./Badge";
export { Button } from "./Button";
export type { ButtonProps } from "./Button";
export { Checkbox } from "./Checkbox";
export type { CheckboxProps } from "./Checkbox";
export { Card } from "./Card";
export type { CardProps } from "./Card";
export { CodeBlock } from "./CodeBlock";
export type { CodeBlockProps } from "./CodeBlock";
export { CommandBar } from "./CommandBar";
export type { CommandBarProps } from "./CommandBar";
export { ConfirmProvider } from "./confirm/ConfirmProvider";
export { useConfirm } from "./confirm/useConfirm";
export type { ConfirmFn, ConfirmOptions } from "./confirm/useConfirm";
export {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogCloseButton,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "./Dialog";
export type { DialogContentProps } from "./Dialog";
export { CopyButton } from "./CopyButton";
export type { CopyButtonProps } from "./CopyButton";
export { DotGrid } from "./DotGrid";
export type { DotGridProps, DotGridSize, DotGridTone } from "./DotGrid";
export { EmptyState } from "./EmptyState";
export type { EmptyStateProps } from "./EmptyState";
export { ErrorState } from "./ErrorState";
export type { ErrorStateProps } from "./ErrorState";
export { notifyError } from "./errors/notify-error";
export type { NotifyErrorOptions } from "./errors/notify-error";
export { runWithSudoRetry } from "./errors/run-with-sudo";
export { runWithReauthRetry } from "./errors/run-with-reauth";
export { isNotFoundError, toUserError } from "./errors/to-user-error";
export type { UserError, UserErrorContext, UserErrorLink } from "./errors/to-user-error";
export { Field } from "./Field";
export type { FieldControlProps, FieldProps } from "./Field";
export { IconButton } from "./IconButton";
export type { IconButtonProps } from "./IconButton";
export { Input } from "./Input";
export type { InputProps } from "./Input";
export { List } from "./List";
export type { ListProps } from "./List";
export { MonoTitle } from "./MonoTitle";
export type { MonoTitleProps } from "./MonoTitle";
export { Pill } from "./Pill";
export type { PillProps, PillTone } from "./Pill";
export { Popover, PopoverAnchor, PopoverClose, PopoverContent, PopoverTrigger } from "./Popover";
export type { PopoverContentProps, PopoverProps } from "./Popover";
export { RowMenu } from "./RowMenu";
export type { RowMenuEntry, RowMenuItem, RowMenuProps, RowMenuSeparator } from "./RowMenu";
export {
  Sheet,
  SheetClose,
  SheetCloseButton,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "./Sheet";
export type { SheetContentProps, SheetProps } from "./Sheet";
export { Select } from "./Select";
export type { SelectOption, SelectProps } from "./Select";
export { Skeleton } from "./Skeleton";
export type { SkeletonProps } from "./Skeleton";
export { StatusChip } from "./StatusChip";
export type { StatusChipProps } from "./StatusChip";
export { statusTone } from "./status-tone";
export type { EntityType, ToneToken } from "./status-tone";
export { Switch } from "./Switch";
export type { SwitchProps } from "./Switch";
export { Table } from "./Table";
export type { ColumnWidth, TableColumn, TableProps } from "./Table";
export { Tabs, TabsContent, TabsList, TabsTrigger } from "./Tabs";
export type { TabsListProps, TabsVariant } from "./Tabs";
export { Textarea } from "./Textarea";
export type { TextareaProps } from "./Textarea";
export { Toaster } from "./Toaster";
// sonner's `toast`, re-exported so v2 code fires toasts without importing sonner (same global store).
export { toast } from "sonner";
export type { ToasterProps } from "./Toaster";
export { Tooltip, TooltipProvider } from "./Tooltip";
export type { TooltipProps } from "./Tooltip";
