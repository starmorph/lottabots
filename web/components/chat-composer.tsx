import { useId, useRef, useState } from 'react';
import type { ReactNode, Ref } from 'react';
import { AuiIf, ComposerPrimitive } from '@assistant-ui/react';
import { Icon } from './ui';

export type ChatComposerProps = {
  botName: string;
  busy: boolean;
  onUploadFiles: (files: File[]) => void;
  onPreviousAttachments?: () => void;
  onAttach?: () => void;
  inputRef?: Ref<HTMLTextAreaElement>;
  inputId?: string;
  placeholder?: string;
  /** Slots are rendered unchanged; callers own authorized content and artifact URLs. */
  reply?: ReactNode;
  attachments?: ReactNode;
  status?: ReactNode;
  stopping?: string;
  stopDisabled?: boolean;
  cancelLabel?: string;
  /**
   * Set when the server queues messages sent during a task. The runtime then
   * reports no run, so sending stays available; this owns the stop control.
   */
  queue?: { running: boolean; onStop: () => void };
};

/** Shared composer chrome; the surrounding AssistantRuntimeProvider owns sending and cancellation. */
export function ChatComposer({
  botName,
  busy,
  onUploadFiles,
  onAttach,
  onPreviousAttachments,
  inputRef,
  inputId = 'prompt',
  placeholder,
  reply,
  attachments,
  status,
  stopping = '',
  stopDisabled = !!stopping,
  cancelLabel = 'Stop working',
  queue,
}: ChatComposerProps) {
  const attachmentMenu = useRef<HTMLDivElement>(null),
    filePicker = useRef<HTMLInputElement>(null),
    menuId = useId(),
    [dragging, setDragging] = useState(false);
  return (
    <ComposerPrimitive.Root
      className={`composer ${dragging ? 'dragging' : ''}`}
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes('Files')) {
          event.preventDefault();
          setDragging(true);
        }
      }}
      onDragLeave={(event) => {
        if (
          !(event.relatedTarget instanceof Node) ||
          !event.currentTarget.contains(event.relatedTarget)
        )
          setDragging(false);
      }}
      onDrop={(event) => {
        event.preventDefault();
        setDragging(false);
        if (!busy) onUploadFiles(Array.from(event.dataTransfer.files));
      }}
      onPaste={(event) => {
        const pasted = Array.from(event.clipboardData.files);
        if (pasted.length && !busy) {
          event.preventDefault();
          onUploadFiles(pasted);
        }
      }}
    >
      {reply}
      {attachments}
      {status}
      <div className="composer-line">
        <div className="attachment-control">
          <button
            type="button"
            className="add-files"
            aria-label="Attach files"
            title="Add files"
            popoverTarget={menuId}
            disabled={busy}
            onClick={(event) => {
              const bounds = event.currentTarget.getBoundingClientRect(),
                menu = attachmentMenu.current;
              if (menu) {
                menu.style.left = `${Math.max(12, Math.min(bounds.left, window.innerWidth - 254))}px`;
                menu.style.bottom = `${window.innerHeight - bounds.top + 8}px`;
              }
            }}
          >
            <Icon name="plus" size={20} />
          </button>
          <div ref={attachmentMenu} id={menuId} popover="auto" className="attachment-menu">
            <button
              type="button"
              onClick={() => {
                attachmentMenu.current?.hidePopover();
                filePicker.current?.click();
              }}
            >
              <Icon name="attach" />
              Upload files or images
            </button>
            {onAttach && (
              <button
                type="button"
                onClick={() => {
                  attachmentMenu.current?.hidePopover();
                  onAttach();
                }}
              >
                <Icon name="file" />
                Choose from drive
              </button>
            )}
            {onPreviousAttachments && (
              <button
                type="button"
                onClick={() => {
                  attachmentMenu.current?.hidePopover();
                  onPreviousAttachments();
                }}
              >
                <Icon name="attach" />
                Previous attachments
              </button>
            )}
            <p>Up to 8 files · 4 MB each</p>
          </div>
          <input
            ref={filePicker}
            type="file"
            multiple
            hidden
            aria-label="Upload files or images"
            onChange={(event) => {
              onUploadFiles(Array.from(event.target.files || []));
              event.target.value = '';
            }}
          />
        </div>
        <ComposerPrimitive.Input
          ref={inputRef}
          id={inputId}
          aria-label={`Message ${botName}`}
          placeholder={placeholder ?? `Message ${botName}…`}
          maxLength={8000}
          rows={1}
          submitMode="enter"
        />
        {queue ? (
          <>
            <AuiIf condition={(state) => !queue.running || !state.composer.isEmpty}>
              <ComposerPrimitive.Send
                className="button primary send"
                aria-label={queue.running ? 'Queue message' : 'Send message'}
                title={queue.running ? `Queue message · ${botName} reads it next` : undefined}
              >
                <Icon name="send" />
              </ComposerPrimitive.Send>
            </AuiIf>
            <AuiIf condition={(state) => queue.running && state.composer.isEmpty}>
              <button
                type="button"
                className="button send"
                aria-label={stopping || cancelLabel}
                disabled={stopDisabled}
                onClick={queue.onStop}
              >
                <Icon name="stop" size={16} />
              </button>
            </AuiIf>
          </>
        ) : (
          <>
            <AuiIf condition={(state) => !state.thread.isRunning}>
              <ComposerPrimitive.Send className="button primary send" aria-label="Send message">
                <Icon name="send" />
              </ComposerPrimitive.Send>
            </AuiIf>
            <AuiIf condition={(state) => state.thread.isRunning}>
              <ComposerPrimitive.Cancel
                className="button send"
                aria-label={stopping || cancelLabel}
                disabled={stopDisabled}
              >
                <Icon name="stop" size={16} />
              </ComposerPrimitive.Cancel>
            </AuiIf>
          </>
        )}
      </div>
    </ComposerPrimitive.Root>
  );
}
