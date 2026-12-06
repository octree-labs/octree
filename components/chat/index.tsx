'use client';

import { useState, useEffect, useRef, useMemo } from 'react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { toast } from 'sonner';
import { Loader2, X, CheckCheck } from 'lucide-react';
import { OctreeLogo } from '@/components/icons/octree-logo';
import { EditSuggestion } from '@/types/edit';
import { useChatStream } from './use-chat-stream';
import { PaywallActions } from '@/stores/paywall';
import { AnalyticsEvents } from '@/lib/analytics/events';
import { track } from '@/lib/analytics/track';
import { useEditProposals } from './use-edit-proposals';
import { useFileAttachments } from './use-file-attachments';
import { ChatMessageComponent } from './chat-message';
import { UsageIndicator } from '@/components/subscription/usage-indicator';
import { ChatInput, ChatInputRef } from './chat-input';
import { EmptyState } from './empty-state';
import { SearchPanel } from './search-panel';
import { CheckpointDivider } from './checkpoint-divider';

interface ChatProps {
  onEditSuggestion: (edit: EditSuggestion | EditSuggestion[]) => void;
  onAcceptEdit: (suggestionId: string) => void;
  onRejectEdit: (suggestionId: string) => void;
  onRestoreCheckpoint?: (content: string) => void;
  editSuggestions: EditSuggestion[];
  fileContent: string;
  textFromEditor: string | null;
  setTextFromEditor: (text: string | null) => void;
  selectionRange?: {
    startLineNumber: number;
    startColumn: number;
    endLineNumber: number;
    endColumn: number;
  } | null;
  projectFiles?: Array<{ path: string; content: string }>;
  currentFilePath?: string | null;
  isOpen: boolean;
  setIsOpen: React.Dispatch<React.SetStateAction<boolean>>;
  /** Rendered as an editor tab: no close button. */
  embedded?: boolean;
  autoSendMessage?: string | null;
  setAutoSendMessage?: (message: string | null) => void;
  /** Put in the input for the user to finish and send (unlike autoSendMessage, not sent). */
  draftMessage?: string | null;
  setDraftMessage?: (message: string | null) => void;
  projectId?: string;
  autoFocus?: boolean;
  /** Shown above the input on the chat tab, e.g. the first-edit nudge. */
  banner?: React.ReactNode;
}

interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
}

export function Chat({
  isOpen,
  setIsOpen,
  embedded = false,
  onEditSuggestion,
  onAcceptEdit,
  onRejectEdit,
  editSuggestions,
  fileContent,
  textFromEditor,
  setTextFromEditor,
  selectionRange,
  projectFiles = [],
  currentFilePath = null,
  autoSendMessage,
  setAutoSendMessage,
  draftMessage,
  setDraftMessage,
  projectId,
  onRestoreCheckpoint,
  autoFocus = true,
  banner,
}: ChatProps) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [conversionStatus, setConversionStatus] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [activeTab, setActiveTab] = useState<'chat' | 'search'>('chat');
  const [contextCalledIds, setContextCalledIds] = useState<Set<string>>(new Set());
  const [toolBoundaries, setToolBoundaries] = useState<Map<string, Array<{ toolName: string; textIndex: number }>>>(new Map());

  const chatContainerRef = useRef<HTMLDivElement>(null);
  const shouldStickToBottomRef = useRef<boolean>(true);
  const currentAssistantIdRef = useRef<string | null>(null);
  const chatInputRef = useRef<ChatInputRef>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const checkpointsRef = useRef<Map<string, string>>(new Map());

  useEffect(() => {
    if (isOpen) {
      if (autoFocus) {
        chatInputRef.current?.focus();
      }
      scrollToBottom();
    }
  }, [isOpen, autoFocus]);

  // Waits for the chat to be open and idle, so a message queued while a reply
  // is streaming (e.g. Cite in the Papers tab) is sent once it finishes.
  useEffect(() => {
    if (autoSendMessage && isOpen && !isLoading) {
      setInput(autoSendMessage);

      if (setAutoSendMessage) {
        setAutoSendMessage(null);
      }
      setTimeout(() => {
        if (formRef.current) {
          formRef.current.requestSubmit();
        }
      }, 100);
    }
  }, [autoSendMessage, isOpen, isLoading, setAutoSendMessage]);

  useEffect(() => {
    if (!draftMessage || !isOpen) return;
    setInput(draftMessage);
    setDraftMessage?.(null);
    // After the tab becomes visible, so focus lands.
    setTimeout(() => chatInputRef.current?.focus(), 0);
  }, [draftMessage, isOpen, setDraftMessage]);

  const { startStream, parseStream, stopStream } = useChatStream();
  const {
    proposalIndicators,
    clearProposals,
    clearAllProposalsAndTimeouts,
    setPending,
    incrementProgress,
    setError: setProposalError,
    convertEditsToSuggestions,
  } = useEditProposals(fileContent, projectFiles, currentFilePath);
  const {
    attachments,
    addFiles,
    removeAttachment,
    clearAttachments,
    getAttachmentContext,
    canAddMore: canAddMoreAttachments,
    isProcessing: isProcessingAttachments,
  } = useFileAttachments();

  const scrollToBottom = () => {
    if (chatContainerRef.current) {
      chatContainerRef.current.scrollTop =
        chatContainerRef.current.scrollHeight;
    }
  };

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      stopStream();
      clearAllProposalsAndTimeouts();
    };
  }, [stopStream, clearAllProposalsAndTimeouts]);

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();

    const trimmed = input.trim();
    if (!trimmed || isLoading) return;

    setError(null);

    const userDisplayContent = trimmed;

    const userMsg: ChatMessage = {
      id: `${Date.now()}-user`,
      role: 'user',
      content: userDisplayContent,
    };
    checkpointsRef.current.set(userMsg.id, fileContent);
    setMessages((prev) => [...prev, userMsg]);

    track(AnalyticsEvents.AI_EDIT_REQUESTED, {
      has_selection: Boolean(textFromEditor),
      attachment_count: attachments.length,
    });

    setInput('');
    clearAttachments(); // Clear attachments after sending

    // Now start processing (shows conversion status if images)
    setIsLoading(true);
    setConversionStatus(null);
    if (textFromEditor) {
      setTextFromEditor(null);
    }

    // Get attachment context (this extracts content from images with the OpenAI vision route)
    const attachmentContext = await getAttachmentContext((message) => {
      setConversionStatus(message);
    });

    // Clear conversion status - now Claude takes over
    setConversionStatus(null);

    // Build the actual content for Claude (with extracted image content)
    const userContentForClaude = attachmentContext
      ? `${trimmed}${attachmentContext}`
      : trimmed;

    clearProposals();

    const assistantId = `${Date.now()}-assistant`;
    currentAssistantIdRef.current = assistantId;

    try {
      // Create messages array with the actual content for Claude (including image analysis)
      const messagesForClaude = [
        ...messages, // All previous messages
        { ...userMsg, content: userContentForClaude }, // User message with enhanced content
      ];

      const { response, controller } = await startStream(
        messagesForClaude,
        fileContent,
        textFromEditor,
        selectionRange,
        {
          currentFilePath,
          projectFiles,
        },
        {
          onTextUpdate: (text) => {
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId ? { ...m, content: text } : m
              )
            );
            if (shouldStickToBottomRef.current) scrollToBottom();
          },
          onEdits: (edits) => {
            const suggestions = convertEditsToSuggestions(edits, assistantId);
            if (suggestions.length > 0) {
              onEditSuggestion(suggestions);
            }
          },
          onToolCall: (name, count, violations, progressIncrement, textLength) => {
            if (name === 'get_context') {
              setContextCalledIds(prev => new Set(prev).add(assistantId));
            }
            if (name === 'edit') {
              const violationCount = Array.isArray(violations)
                ? violations.length
                : undefined;
              if (typeof count === 'number') {
                setPending(assistantId, count, violationCount);
              }
              if (typeof progressIncrement === 'number') {
                incrementProgress(assistantId, progressIncrement, true);
              }
            }
            if (name === 'compile_success') {
              window.dispatchEvent(new Event('agent-compile'));
            }
            if (typeof textLength === 'number') {
              setToolBoundaries(prev => {
                const next = new Map(prev);
                const existing = next.get(assistantId) || [];
                next.set(assistantId, [...existing, { toolName: name, textIndex: textLength }]);
                return next;
              });
            }
          },
          onError: (errorMsg) => {
            setError(new Error(errorMsg));
            setProposalError(assistantId, errorMsg);
          },
          onStatus: (state) => {
            if (state === 'started') setIsLoading(true);
          },
        },
        projectId
      );

      if (!response.ok || !response.body) {
        let errorMessage = `Request failed with ${response.status}`;
        try {
          const data = await response.json();
          errorMessage = data.error || errorMessage;
          // Free user out of daily AI edits: the fix is upgrading, so show the paywall.
          if (response.status === 429) {
            track(AnalyticsEvents.EDIT_LIMIT_HIT, {
              is_pro: !data.upgradeRequired,
              source: 'chat',
            });
          }
          if (response.status === 429 && data.limitReached) {
            // Free: upgrade or buy credits. Pro at the monthly cap: credits only.
            PaywallActions.open('ai-edit', data.upgradeRequired ? 'daily_limit' : 'monthly_limit');
          }
        } catch {
          // Use default
        }

        setMessages((prev) => [
          ...prev,
          { id: assistantId, role: 'assistant', content: '' },
        ]);
        setProposalError(assistantId, errorMessage);
        throw new Error(errorMessage);
      }

      setMessages((prev) => [
        ...prev,
        { id: assistantId, role: 'assistant', content: '' },
      ]);

      if (response.body) {
        const reader = response.body.getReader();
        await parseStream(reader, {
          onTextUpdate: (text) => {
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId ? { ...m, content: text } : m
              )
            );
            if (shouldStickToBottomRef.current) scrollToBottom();
          },
          onEdits: (edits) => {
            const suggestions = convertEditsToSuggestions(edits, assistantId);
            if (suggestions.length > 0) {
              onEditSuggestion(suggestions);
            }
          },
          onToolCall: (name, count, violations, progressIncrement, textLength) => {
            if (name === 'get_context') {
              setContextCalledIds(prev => new Set(prev).add(assistantId));
            }
            if (name === 'edit') {
              const violationCount = Array.isArray(violations)
                ? violations.length
                : undefined;
              if (typeof count === 'number') {
                setPending(assistantId, count, violationCount);
              }
              if (typeof progressIncrement === 'number') {
                incrementProgress(assistantId, progressIncrement, true);
              }
            }
            if (name === 'compile_success') {
              window.dispatchEvent(new Event('agent-compile'));
            }
            if (typeof textLength === 'number') {
              setToolBoundaries(prev => {
                const next = new Map(prev);
                const existing = next.get(assistantId) || [];
                next.set(assistantId, [...existing, { toolName: name, textIndex: textLength }]);
                return next;
              });
            }
          },
          onError: (errorMsg) => {
            setError(new Error(errorMsg));
            setProposalError(assistantId, errorMsg);
          },
          onStatus: (state) => {
            if (state === 'started') setIsLoading(true);
          },
        });
      }
    } catch (err) {
      console.error('Octra Agent API error:', err);
      if ((err as any)?.name !== 'AbortError') {
        setError(err);
      } else {
        // AbortError - user stopped it, remove incomplete message
        if (currentAssistantIdRef.current) {
          setMessages((prev) =>
            prev.filter((m) => m.id !== currentAssistantIdRef.current)
          );
        }
      }
    } finally {
      setIsLoading(false);
      setInput('');
      currentAssistantIdRef.current = null;
      window.dispatchEvent(new Event('usage-update'));
    }
  };

  useEffect(() => {
    if (error) {
      console.error('Chat error:', error);
    }
  }, [error]);

  useEffect(() => {
    if (shouldStickToBottomRef.current) scrollToBottom();
  }, [messages, isLoading, conversionStatus]);

  useEffect(() => {
    const el = chatContainerRef.current;
    if (!el) return;

    const onScroll = () => {
      const { scrollTop, clientHeight, scrollHeight } = el;
      shouldStickToBottomRef.current =
        scrollTop + clientHeight >= scrollHeight - 80;
    };

    el.addEventListener('scroll', onScroll);
    onScroll();
    return () => el.removeEventListener('scroll', onScroll);
  }, []);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'b') {
        const target = e.target as HTMLElement;
        if (target.tagName !== 'INPUT' && target.tagName !== 'TEXTAREA') {
          e.preventDefault();
          setIsOpen((prev) => !prev);
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [setIsOpen]);

  // Cite from search: attach the BibTeX as context and ask the agent to add it.
  const handleCite = (bibtex: string) => {
    setTextFromEditor(bibtex);
    setActiveTab('chat');
    if (isLoading) {
      toast.info('BibTeX attached. Send it once Octra finishes the current reply.');
      return;
    }
    setAutoSendMessage?.('Add this paper to the bibliography as a reference.');
  };

  const clearHistory = () => {
    setMessages([]);
    checkpointsRef.current.clear();
    setToolBoundaries(new Map());
  };

  const handleRestoreCheckpoint = (messageId: string) => {
    const snapshot = checkpointsRef.current.get(messageId);
    if (snapshot === undefined) return;
    const msgIndex = messages.findIndex((m) => m.id === messageId);
    if (msgIndex === -1) return;
    setMessages((prev) => prev.slice(0, msgIndex));
    onRestoreCheckpoint?.(snapshot);
  };

  // Group suggestions by messageId
  const suggestionsByMessage = useMemo(() => {
    const map = new Map<string, EditSuggestion[]>();
    for (const suggestion of editSuggestions) {
      if (suggestion.messageId) {
        const existing = map.get(suggestion.messageId) || [];
        existing.push(suggestion);
        map.set(suggestion.messageId, existing);
      }
    }
    return map;
  }, [editSuggestions]);

  if (!isOpen) {
    return null;
  }

  return (
    // `data-ph-mask`: prompts and AI replies are masked in PostHog session replay.
    <div className="flex h-full flex-col bg-white" data-ph-mask="">
      {/* In the editor the pane tabs above replace this header (paper search is
          its own Papers tab there); the mobile overlay keeps it. */}
      {!embedded && (
        <div className="flex flex-shrink-0 items-center justify-between border-b border-slate-200 px-4 py-2">
          <div className="flex items-center gap-1.5">
            <OctreeLogo className="h-5 w-5" />
            <h3 className="text-sm font-semibold text-slate-800">Octra</h3>
            <div className="ml-1.5 flex items-center gap-1 border-l border-slate-200 pl-3">
              {(['chat', 'search'] as const).map((tab) => (
                <button
                  key={tab}
                  onClick={() => setActiveTab(tab)}
                  className={cn(
                    'rounded-md px-1.5 py-0.5 text-xs capitalize transition-colors',
                    activeTab === tab ? 'font-medium text-slate-700' : 'text-slate-400 hover:text-slate-600'
                  )}
                >
                  {tab}
                </button>
              ))}
            </div>
          </div>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setIsOpen(false)}
            className="h-7 w-7 rounded-md p-0 text-slate-500 hover:bg-slate-100 hover:text-slate-700"
            title="Close chat"
          >
            <X size={14} />
          </Button>
        </div>
      )}

      <div className="flex min-h-0 flex-1 flex-col">
        {!embedded && activeTab === 'search' ? (
          <SearchPanel onCite={handleCite} />
        ) : (
          <>
            <div
              ref={chatContainerRef}
              className="flex-1 overflow-y-auto overflow-x-hidden p-4 scrollbar-thin scrollbar-track-transparent scrollbar-thumb-neutral-300"
            >
              {messages.length === 0 && !isLoading && !conversionStatus && (
                <EmptyState />
              )}
              {(() => {
                let userMsgCount = 0;
                return messages.map((message, index) => {
                  const isUser = message.role === 'user';
                  const showCheckpoint =
                    isUser &&
                    userMsgCount > 0 &&
                    !!onRestoreCheckpoint &&
                    checkpointsRef.current.has(message.id);
                  if (isUser) userMsgCount++;
                  return (
                    <div key={message.id}>
                      {showCheckpoint && (
                        <CheckpointDivider
                          onRestore={() => handleRestoreCheckpoint(message.id)}
                        />
                      )}
                      <ChatMessageComponent
                        message={message}
                        isLoading={isLoading && index === messages.length - 1}
                        proposalIndicator={proposalIndicators[message.id]}
                        hasGetContext={contextCalledIds.has(message.id)}
                        textFromEditor={textFromEditor}
                        suggestions={suggestionsByMessage.get(message.id) || []}
                        onAcceptEdit={onAcceptEdit}
                        onRejectEdit={onRejectEdit}
                        toolBoundaries={toolBoundaries.get(message.id)}
                      />
                    </div>
                  );
                });
              })()}

              {conversionStatus && (
                <div className="mb-4 rounded-lg border border-blue-200 bg-blue-50/50 px-3 py-2">
                  <div className="flex items-center gap-2 text-sm text-primary">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    <span className="font-medium">{conversionStatus}</span>
                  </div>
                </div>
              )}
            </div>

            {banner && <div className="shrink-0 px-3 pb-2">{banner}</div>}

            <ChatInput
              footerStart={<UsageIndicator />}
              ref={chatInputRef}
              formRef={formRef}
              input={input}
              isLoading={isLoading}
              textFromEditor={textFromEditor}
              attachments={attachments}
              canAddMoreAttachments={canAddMoreAttachments}
              hasMessages={messages.length > 0}
              onInputChange={setInput}
              onSubmit={handleSubmit}
              onClearEditor={() => setTextFromEditor(null)}
              onStop={() => {
                console.log(
                  '[Chat] Stop button clicked, currentAssistantId:',
                  currentAssistantIdRef.current
                );

                stopStream();
                clearAllProposalsAndTimeouts();

                const messageIdToRemove = currentAssistantIdRef.current;
                if (messageIdToRemove) {
                  setMessages((prev) => {
                    const filtered = prev.filter((m) => m.id !== messageIdToRemove);
                    console.log(
                      '[Chat] Removed message, before:',
                      prev.length,
                      'after:',
                      filtered.length
                    );
                    return filtered;
                  });
                  currentAssistantIdRef.current = null;
                }

                setIsLoading(false);
                setConversionStatus(null);
                setError(null);
              }}
              onFilesSelected={addFiles}
              onRemoveAttachment={removeAttachment}
              onResetError={() => setError(null)}
              onClearHistory={clearHistory}
            />
          </>
        )}
      </div>
    </div>
  );
}
