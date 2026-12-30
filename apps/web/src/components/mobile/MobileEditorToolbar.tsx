import { useState, useEffect, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import type { Editor } from "@tiptap/react";
import { cn } from "@/lib/utils";
import { useEditorUiState } from "@/components/ui/use-editor-ui-state";
import {
  Bold,
  Italic,
  Underline as UnderlineIcon,
  Strikethrough,
  Code,
  Heading1,
  Heading2,
  Heading3,
  List,
  ListOrdered,
  CheckSquare,
  Quote,
  Link2,
  Highlighter,
  Undo,
  Redo,
  Minus as HrIcon,
  X,
  ChevronUp,
} from "lucide-react";

interface MobileEditorToolbarProps {
  editor: Editor | null;
  onDismiss?: () => void;
}

interface ToolbarAction {
  id: string;
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  command: (editor: Editor) => void;
  isActive?: (editor: Editor) => boolean;
  canRun?: (editor: Editor) => boolean;
}

const TOOLBAR_GROUPS: { items: ToolbarAction[] }[] = [
  {
    items: [
      {
        id: "bold", icon: Bold, label: "Bold",
        command: (e) => e.chain().focus().toggleBold().run(),
        isActive: (e) => e.isActive("bold"),
      },
      {
        id: "italic", icon: Italic, label: "Italic",
        command: (e) => e.chain().focus().toggleItalic().run(),
        isActive: (e) => e.isActive("italic"),
      },
      {
        id: "underline", icon: UnderlineIcon, label: "Underline",
        command: (e) => e.chain().focus().toggleUnderline().run(),
        isActive: (e) => e.isActive("underline"),
      },
      {
        id: "strike", icon: Strikethrough, label: "Strike",
        command: (e) => e.chain().focus().toggleStrike().run(),
        isActive: (e) => e.isActive("strike"),
      },
      {
        id: "code", icon: Code, label: "Code",
        command: (e) => e.chain().focus().toggleCode().run(),
        isActive: (e) => e.isActive("code"),
      },
      {
        id: "highlight", icon: Highlighter, label: "Highlight",
        command: (e) => e.chain().focus().toggleHighlight().run(),
        isActive: (e) => e.isActive("highlight"),
      },
    ],
  },
  {
    items: [
      {
        id: "h1", icon: Heading1, label: "Heading 1",
        command: (e) => e.chain().focus().toggleHeading({ level: 1 }).run(),
        isActive: (e) => e.isActive("heading", { level: 1 }),
      },
      {
        id: "h2", icon: Heading2, label: "Heading 2",
        command: (e) => e.chain().focus().toggleHeading({ level: 2 }).run(),
        isActive: (e) => e.isActive("heading", { level: 2 }),
      },
      {
        id: "h3", icon: Heading3, label: "Heading 3",
        command: (e) => e.chain().focus().toggleHeading({ level: 3 }).run(),
        isActive: (e) => e.isActive("heading", { level: 3 }),
      },
    ],
  },
  {
    items: [
      {
        id: "bullet", icon: List, label: "Bullet list",
        command: (e) => e.chain().focus().toggleBulletList().run(),
        isActive: (e) => e.isActive("bulletList"),
      },
      {
        id: "ordered", icon: ListOrdered, label: "Numbered list",
        command: (e) => e.chain().focus().toggleOrderedList().run(),
        isActive: (e) => e.isActive("orderedList"),
      },
      {
        id: "task", icon: CheckSquare, label: "Task list",
        command: (e) => e.chain().focus().toggleTaskList().run(),
        isActive: (e) => e.isActive("taskList"),
      },
      {
        id: "quote", icon: Quote, label: "Quote",
        command: (e) => e.chain().focus().toggleBlockquote().run(),
        isActive: (e) => e.isActive("blockquote"),
      },
    ],
  },
  {
    items: [
      {
        id: "undo", icon: Undo, label: "Undo",
        command: (e) => e.chain().focus().undo().run(),
        canRun: (e) => e.can().undo(),
      },
      {
        id: "redo", icon: Redo, label: "Redo",
        command: (e) => e.chain().focus().redo().run(),
        canRun: (e) => e.can().redo(),
      },
    ],
  },
];

function useKeyboardHeight() {
  const [height, setHeight] = useState(0);

  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;

    const update = () => {
      const diff = window.innerHeight - vv.height;
      setHeight(diff > 80 ? diff : 0);
    };

    vv.addEventListener("resize", update);
    vv.addEventListener("scroll", update);
    update();

    return () => {
      vv.removeEventListener("resize", update);
      vv.removeEventListener("scroll", update);
    };
  }, []);

  return height;
}

function toolbarState(editor: Editor): boolean[] {
  return [
    editor.isEditable,
    ...TOOLBAR_GROUPS.flatMap((group) =>
      group.items.flatMap((action) => [action.isActive?.(editor) ?? false, action.canRun ? action.canRun(editor) : true]),
    ),
  ];
}

export function MobileEditorToolbar({ editor, onDismiss }: MobileEditorToolbarProps) {
  const keyboardHeight = useKeyboardHeight();
  // Re-render only when an active / enabled flag changes (not once per transaction, see useEditorUiState).
  useEditorUiState(editor, toolbarState);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [portalTarget, setPortalTarget] = useState<HTMLElement | null>(null);

  useLayoutEffect(() => {
    if (!editor) return;
    // Keep modal editor controls inside its focus and pointer-event boundary.
    setPortalTarget(editor.view.dom.closest<HTMLElement>('[role="dialog"]') ?? document.body);
  }, [editor]);

  if (!editor || !portalTarget || keyboardHeight === 0) return null;

  const inDialog = portalTarget !== document.body;
  const bottomInset = inDialog ? window.innerHeight - portalTarget.getBoundingClientRect().bottom : 0;
  const blocked = !editor.isEditable || editor.view.dom.closest('[inert]') !== null;

  const toolbar = (
    <div
      role="toolbar"
      aria-label="Markdown formatting"
      className={cn(
        "left-0 right-0 z-[100] border-t border-border bg-background/98 backdrop-blur-md",
        inDialog ? "absolute" : "fixed",
      )}
      style={{
        bottom: `${keyboardHeight - bottomInset}px`,
      }}
    >
      <div
        ref={scrollRef}
        className="flex items-center gap-0.5 overflow-x-auto scrollbar-hide px-1.5 py-1.5"
      >
        {TOOLBAR_GROUPS.map((group, gi) => (
          <div key={gi} className="flex items-center gap-0.5 shrink-0">
            {gi > 0 && (
              <div className="h-5 w-px bg-border mx-0.5 shrink-0" />
            )}
            {group.items.map((action) => {
              const active = action.isActive?.(editor) ?? false;
              const disabled = blocked || (action.canRun ? !action.canRun(editor) : false);
              return (
                <button
                  key={action.id}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    if (!editor.isEditable || editor.view.dom.closest('[inert]')) return;
                    action.command(editor);
                  }}
                  disabled={disabled}
                  title={action.label}
                  className={cn(
                    "flex h-9 w-9 shrink-0 items-center justify-center rounded-lg transition-colors active:scale-90",
                    active
                      ? "bg-primary/15 text-primary"
                      : "text-muted-foreground active:bg-muted",
                    disabled && "opacity-30",
                  )}
                >
                  <action.icon className="h-4.5 w-4.5" />
                </button>
              );
            })}
          </div>
        ))}

        {/* Dismiss / hide keyboard */}
        <div className="flex items-center gap-0.5 shrink-0 ml-auto pl-1">
          <div className="h-5 w-px bg-border mx-0.5 shrink-0" />
          <button
            onMouseDown={(e) => {
              e.preventDefault();
              editor.commands.blur();
              onDismiss?.();
            }}
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-muted-foreground active:bg-muted active:scale-90 transition-colors"
            title="Hide keyboard"
          >
            <ChevronUp className="h-4.5 w-4.5 rotate-180" />
          </button>
        </div>
      </div>
    </div>
  );

  return createPortal(toolbar, portalTarget);
}
