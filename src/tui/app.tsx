import { useStdin, useStdout } from "ink";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { CommandPalette } from "./components/command-palette.js";
import { Composer } from "./components/composer.js";
import { HelpPanel } from "./components/help-panel.js";
import { ShellFrame } from "./components/shell-frame.js";
import { StatusPanel } from "./components/status-panel.js";
import {
  type PaletteState,
  buildPaletteItems,
  closePalette,
  createPaletteState,
  movePaletteSelection,
  openPalette,
  selectPaletteItem,
  setPaletteQuery,
} from "./hooks/use-command-palette.js";
import {
  type ApprovalSelection,
  ApprovalsScene,
  approvalPages,
  pendingApprovals,
} from "./scenes/approvals.js";
import { ChatScene } from "./scenes/chat.js";
import { MCPScene } from "./scenes/mcp.js";
import { PlaceholderScene } from "./scenes/placeholder.js";
import { ResumeScene } from "./scenes/resume.js";
import { ReviewScene } from "./scenes/review.js";
import { SettingsScene } from "./scenes/settings.js";
import { TasksScene } from "./scenes/tasks.js";
import { dropLastGrapheme } from "./shell/columns.js";
import {
  ROOT_SCENE,
  completeSlashCommand,
  findShellCommand,
  getCommandSuggestions,
  parseGotoCommand,
} from "./shell/router.js";
import { type KeyDescriptor, createKeyDecoder, dispatchShortcut } from "./shell/shortcuts.js";
import {
  type ShellState,
  createInitialShellState,
  selectStatusSummary,
  selectTaskBoardSummary,
} from "./shell/state.js";
import type { ShellStore } from "./shell/store.js";
import type { TUIPanel, TUIScene, TerminalCapabilities } from "./types.js";

export interface TUIAppProps {
  scene?: TUIScene;
  capabilities: TerminalCapabilities;
  shellState?: ShellState;
  shellStore?: Pick<ShellStore, "getState" | "subscribe" | "navigate">;
  onInterrupt?: () => void;
  onSubmitTask?: (input: string) => Promise<unknown> | unknown;
  onExecuteCommand?: (input: string) =>
    | Promise<{ handled: boolean; note?: string; navigateTo?: TUIScene }>
    | {
        handled: boolean;
        note?: string;
        navigateTo?: TUIScene;
      };
}

function renderScene(
  state: ShellState,
  selection: ApprovalSelection | undefined,
  columns: number,
  color: boolean,
) {
  if (state.activeScene === "chat") {
    const pending = pendingApprovals(state.approvals);
    return (
      <ChatScene
        chat={state.chat}
        color={color}
        pendingApproval={pending[0]}
        pendingApprovalCount={pending.length}
      />
    );
  }

  if (state.activeScene === "tasks") {
    return <TasksScene summary={selectTaskBoardSummary(state)} />;
  }

  if (state.activeScene === "approvals") {
    return <ApprovalsScene approvals={state.approvals} selection={selection} columns={columns} />;
  }

  if (state.activeScene === "resume") {
    return <ResumeScene catalog={state.resumeCatalog} resume={state.resume} />;
  }

  if (state.activeScene === "review") {
    return <ReviewScene findings={state.reviewFindings} />;
  }

  if (state.activeScene === "settings") {
    return <SettingsScene snapshot={state.configSnapshot} validation={state.configValidation} />;
  }

  if (state.activeScene === "mcp") {
    return <MCPScene servers={state.mcpServers} />;
  }

  return <PlaceholderScene scene={state.activeScene} />;
}

function renderPanel(panel: TUIPanel, state: ShellState) {
  if (panel === "help") {
    return <HelpPanel />;
  }

  return <StatusPanel summary={selectStatusSummary(state)} />;
}

function subscribeNoop(): () => void {
  return () => undefined;
}

export function TUIApp({
  scene = ROOT_SCENE,
  capabilities,
  shellState,
  shellStore,
  onInterrupt,
  onSubmitTask,
  onExecuteCommand,
}: TUIAppProps) {
  const fallbackState = shellState ?? createInitialShellState({ activeScene: scene });
  const [composerDraft, setComposerDraft] = useState("");
  const [composerNote, setComposerNote] = useState<string | undefined>();
  const [palette, setPalette] = useState<PaletteState>(createPaletteState);
  const [activePanel, setActivePanel] = useState<TUIPanel | undefined>();
  const [suggestionIndex, setSuggestionIndex] = useState(0);
  const [isBusy, setIsBusy] = useState(false);
  const { stdin, setRawMode } = useStdin();
  const { stdout } = useStdout();
  const [columns, setColumns] = useState(stdout.columns || 80);
  const [selection, setSelection] = useState<ApprovalSelection>();
  const selectionRef = useRef<ApprovalSelection>();
  const keyHandlerRef = useRef<(key: KeyDescriptor) => void>();
  const composerDraftRef = useRef(composerDraft);
  const paletteRef = useRef(palette);
  const panelRef = useRef(activePanel);
  const suggestionIndexRef = useRef(suggestionIndex);
  const isMountedRef = useRef(true);
  const state = useSyncExternalStore(
    shellStore
      ? (onStoreChange) =>
          shellStore.subscribe(() => {
            onStoreChange();
          })
      : subscribeNoop,
    shellStore ? () => shellStore.getState() : () => fallbackState,
    shellStore ? () => shellStore.getState() : () => fallbackState,
  );

  // slash 建议由草稿派生，不额外持有状态，避免与草稿产生不一致。
  const suggestions = useMemo(() => getCommandSuggestions(composerDraft), [composerDraft]);
  const suggestionsRef = useRef(suggestions);
  const activeSceneRef = useRef(state.activeScene);
  const approvalsRef = useRef(state.approvals);
  const draftApprovalId = useRef<string>();

  // 一旦展示过选择，就只按 ID 追踪。旧项结算后不把迟到的 Y 转交给新项。
  useLayoutEffect(() => {
    approvalsRef.current = state.approvals;
    selectionRef.current = selection;
    if (state.activeScene !== "approvals") {
      setSelection(undefined);
    } else if (!selection) {
      const first = pendingApprovals(state.approvals)[0];
      if (first) setSelection({ id: first.id, page: 0 });
    }
  }, [selection, state.activeScene, state.approvals]);

  useEffect(() => {
    composerDraftRef.current = composerDraft;
  }, [composerDraft]);

  useEffect(() => {
    paletteRef.current = palette;
  }, [palette]);

  useEffect(() => {
    panelRef.current = activePanel;
  }, [activePanel]);

  useEffect(() => {
    suggestionsRef.current = suggestions;
  }, [suggestions]);

  useEffect(() => {
    activeSceneRef.current = state.activeScene;
  }, [state.activeScene]);

  useEffect(() => {
    suggestionIndexRef.current = suggestionIndex;
  }, [suggestionIndex]);

  // 候选项变化后把高亮收回可用范围，否则删字缩短列表时会指向空位。
  useEffect(() => {
    setSuggestionIndex((current) =>
      suggestions.length === 0 ? 0 : Math.min(current, suggestions.length - 1),
    );
  }, [suggestions]);

  useEffect(() => {
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const openCommandPalette = useCallback(() => {
    setPalette((current) => openPalette(current, buildPaletteItems()));
  }, []);

  const runPaletteSelection = useCallback((selectedValue: string) => {
    // 统一填入 composer 由用户确认，命令可能还需要参数，直接执行容易误触。
    setComposerDraft(`${selectedValue} `);
    setComposerNote(undefined);
    setPalette((current) => closePalette(current));
  }, []);

  // 命令面板的键盘交互复用同一个 stdin 处理入口（见下方 handleKey），
  // 这样既兼容 ink-testing-library（useInput 需要 stdin.ref，测试桩不支持），
  // 也保证面板与 composer 不会同时消费按键。

  useLayoutEffect(() => {
    const supportsManagedRawMode =
      typeof (stdin as NodeJS.ReadStream & { ref?: () => void }).ref === "function" &&
      typeof (stdin as NodeJS.ReadStream & { unref?: () => void }).unref === "function" &&
      typeof stdin.read === "function";

    if (!stdin.isTTY || !supportsManagedRawMode) {
      return;
    }

    const resize = () => setColumns(stdout.columns || 80);
    stdout.on("resize", resize);
    setRawMode(true);
    if (stdout.isTTY) stdout.write("\x1b[?2004h");

    return () => {
      if (stdout.isTTY) stdout.write("\x1b[?2004l");
      stdout.removeListener("resize", resize);
      setRawMode(false);
    };
  }, [stdin, stdout, setRawMode]);

  useLayoutEffect(() => {
    const submitDraft = (input: string) => {
      if (input.startsWith("/") && input.includes("\n")) {
        setComposerNote("本地命令请单行输入");
        return;
      }
      let draft = input;
      // 短命令也只能批准开始输入时所见的那一项。
      if (/^\/(?:approve|reject)$/u.test(draft)) {
        const pending = pendingApprovals(approvalsRef.current);
        if (pending.length !== 1 || pending[0].id !== draftApprovalId.current) {
          setComposerNote(
            pending.length
              ? `请指定审批 ID ${pending.map((item) => item.id).join(" ")}`
              : "当前没有待审批动作",
          );
          return;
        }
        draft = `${draft} ${pending[0].id}`;
      }
      // 面板类命令（/help、/status）不落到 controller，纯本地开合。
      const commandMatch = /^\/(\S+)/u.exec(draft);
      if (commandMatch) {
        const command = findShellCommand(commandMatch[1]);
        const hasArgs = /^\/\S+\s+\S/u.test(draft);

        if (command?.panel) {
          setActivePanel(command.panel);
          setComposerDraft("");
          setComposerNote(undefined);
          return;
        }

        // 无参数的场景命令直接导航，省掉一次 controller 往返。
        if (command?.scene && !hasArgs && command.name !== "resume") {
          shellStore?.navigate(command.scene);
          setComposerDraft("");
          setComposerNote(undefined);
          return;
        }
      }

      const targetScene = parseGotoCommand(draft);
      if (targetScene && shellStore) {
        shellStore.navigate(targetScene);
        setComposerDraft("");
        setComposerNote(undefined);
        return;
      }

      if (draft.startsWith("/goto")) {
        setComposerNote("未知场景");
        return;
      }

      if (draft.startsWith("/")) {
        if (onExecuteCommand) {
          setComposerDraft("");
          setIsBusy(true);
          Promise.resolve(onExecuteCommand(draft))
            .then((result) => {
              if (!isMountedRef.current) {
                return;
              }
              if (result.navigateTo) {
                shellStore?.navigate(result.navigateTo);
              }
              setComposerNote(result.note);
            })
            .catch((error: unknown) => {
              if (!isMountedRef.current) {
                return;
              }
              if (!composerDraftRef.current) {
                setComposerDraft(draft);
              }
              setComposerNote(error instanceof Error ? error.message : String(error));
            })
            .finally(() => {
              if (isMountedRef.current) {
                setIsBusy(false);
              }
            });
          return;
        }

        setComposerNote("command bridge pending");
        return;
      }

      if (onSubmitTask) {
        shellStore?.navigate(ROOT_SCENE);
        setComposerDraft("");
        setComposerNote(undefined);
        setIsBusy(true);
        Promise.resolve(onSubmitTask(draft))
          .then(() => {
            if (!isMountedRef.current) {
              return;
            }
            setComposerNote(undefined);
          })
          .catch((error: unknown) => {
            if (!isMountedRef.current) {
              return;
            }
            if (!composerDraftRef.current) {
              setComposerDraft(draft);
            }
            setComposerNote(error instanceof Error ? error.message : String(error));
          })
          .finally(() => {
            if (isMountedRef.current) {
              setIsBusy(false);
            }
          });
        return;
      }

      setComposerNote("task execution bridge pending");
    };

    const acceptSuggestion = () => {
      const suggestion = suggestionsRef.current[suggestionIndexRef.current];
      if (!suggestion) {
        return;
      }

      setComposerDraft(`/${suggestion.command.name} `);
      setComposerNote(undefined);
    };

    const handleKey = (key: KeyDescriptor) => {
      if (key.kind === "control" && key.key === "c") {
        onInterrupt?.();
        return;
      }
      const scene = shellStore?.getState().activeScene ?? activeSceneRef.current;
      if (
        scene === "approvals" &&
        !composerDraftRef.current &&
        !paletteRef.current.open &&
        !panelRef.current
      ) {
        const pending = pendingApprovals(approvalsRef.current);
        const selection = selectionRef.current;
        const index = pending.findIndex((entry) => entry.id === selection?.id);
        if (key.kind === "arrow" && pending.length) {
          const next =
            index < 0
              ? 0
              : (index + (key.direction === "down" ? 1 : -1) + pending.length) % pending.length;
          setSelection({ id: pending[next].id, page: 0 });
          return;
        }
        if (key.kind === "page" && index >= 0 && selection) {
          const count = approvalPages(pending[index], columns).length;
          setSelection({
            ...selection,
            page: Math.max(0, Math.min(count - 1, selection.page + key.delta)),
          });
          return;
        }
        if (key.kind === "text" && /^[yn]$/iu.test(key.text) && pending.length) {
          if (index >= 0 && selection) {
            submitDraft(
              `/${key.text.toLowerCase() === "y" ? "approve" : "reject"} ${selection.id}`,
            );
          }
          return;
        }
      }
      const result = dispatchShortcut(key, {
        draft: composerDraftRef.current,
        hasComposer: true,
        paletteOpen: paletteRef.current.open,
        paletteQuery: paletteRef.current.query,
        panelOpen: panelRef.current !== undefined,
        // 直接问 store 要当前场景：ref 由 effect 回填，按键可能比 effect 先到，
        // 那时读 ref 会拿到上一帧的场景，Esc 就会误判成「已在根场景」而失效。
        activeScene: scene,
        suggestionCount: suggestionsRef.current.length,
      });

      switch (result.type) {
        case "clear-draft":
          setComposerDraft("");
          setComposerNote(undefined);
          return;

        case "submit":
          submitDraft(result.draft);
          return;

        case "complete": {
          const completed = completeSlashCommand(result.draft);
          if (completed) {
            setComposerDraft(completed);
            setComposerNote(undefined);
          }
          return;
        }

        case "delete-char":
          setComposerDraft(dropLastGrapheme);
          setComposerNote(undefined);
          return;

        case "insert-char":
          if (!composerDraftRef.current) {
            const pending = pendingApprovals(approvalsRef.current);
            draftApprovalId.current = pending.length === 1 ? pending[0].id : undefined;
          }
          setComposerDraft((currentDraft) => currentDraft + result.text);
          setComposerNote(undefined);
          return;

        case "suggestion-move":
          setSuggestionIndex((current) => {
            const total = suggestionsRef.current.length;
            if (total === 0) {
              return 0;
            }
            const next = result.direction === "down" ? current + 1 : current - 1;
            return (next + total) % total;
          });
          return;

        case "suggestion-accept":
          acceptSuggestion();
          return;

        case "close-panel":
          setActivePanel(undefined);
          return;

        case "scene-back":
          shellStore?.navigate(ROOT_SCENE);
          return;

        case "open-palette":
          openCommandPalette();
          return;

        case "palette-close":
          setPalette((current) => closePalette(current));
          return;

        case "palette-move":
          setPalette((current) => movePaletteSelection(current, result.direction));
          return;

        case "palette-submit": {
          const selectedItem = selectPaletteItem(paletteRef.current);
          if (selectedItem) {
            runPaletteSelection(selectedItem.item.value);
          }
          return;
        }

        case "palette-query":
          setPalette((current) => setPaletteQuery(current, result.query));
          return;

        default:
          return;
      }
    };

    keyHandlerRef.current = handleKey;
  }, [
    onExecuteCommand,
    onInterrupt,
    onSubmitTask,
    shellStore,
    openCommandPalette,
    runPaletteSelection,
    columns,
  ]);

  useLayoutEffect(() => {
    // 重绘和窗口调整期间也要保留尚未结束的括号粘贴。
    const decoder = createKeyDecoder((key) => keyHandlerRef.current?.(key));
    stdin.on("data", decoder.write);
    return () => {
      stdin.removeListener("data", decoder.write);
      decoder.dispose();
    };
  }, [stdin]);

  return (
    <ShellFrame
      state={state}
      capabilities={capabilities}
      panel={activePanel ? renderPanel(activePanel, state) : undefined}
      footer={
        palette.open ? (
          <CommandPalette state={palette} />
        ) : (
          <Composer
            columns={columns}
            draft={composerDraft}
            note={composerNote}
            suggestions={suggestions}
            selectedSuggestionIndex={suggestionIndex}
            isBusy={isBusy}
          />
        )
      }
    >
      {renderScene(state, selection, columns, capabilities.supportsColor)}
    </ShellFrame>
  );
}
