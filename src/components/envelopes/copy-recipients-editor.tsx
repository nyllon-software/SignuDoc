"use client";

import { PencilIcon, PlusIcon, TrashIcon } from "lucide-react";
import { useState } from "react";

import { ShellButton } from "@/components/shared/form-shell";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

type Person = { email: string; id: string; name: string };

const FAILED_MESSAGE = "Unable to change who gets a copy. Try again.";

/** Sends one change, and shows the page anew once it is made. */
function useChange(envelopeId: string) {
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  async function send(
    method: "DELETE" | "PATCH" | "POST",
    recipientId?: string,
    person?: { email: string; name: string },
  ) {
    setError(null);
    setSaving(true);

    try {
      const response = await fetch(
        `/api/envelopes/${encodeURIComponent(envelopeId)}/copy-recipients${
          recipientId ? `/${encodeURIComponent(recipientId)}` : ""
        }`,
        {
          ...(person
            ? {
                body: JSON.stringify(person),
                headers: { "content-type": "application/json" },
              }
            : {}),
          method,
        },
      );

      if (response.ok) {
        window.location.reload();
        return;
      }

      const payload = (await response.json().catch(() => null)) as {
        error?: string;
      } | null;

      setError(payload?.error ?? FAILED_MESSAGE);
    } catch {
      setError(FAILED_MESSAGE);
    }

    setSaving(false);
  }

  return { clearError: () => setError(null), error, saving, send };
}

function ChangeDialog({
  children,
  confirmLabel,
  description,
  error,
  onClose,
  onConfirm,
  saving,
  title,
}: {
  children?: React.ReactNode;
  confirmLabel: string;
  description: string;
  error: string | null;
  onClose: () => void;
  onConfirm: () => void;
  saving: boolean;
  title: string;
}) {
  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open && !saving) {
          onClose();
        }
      }}
      open
    >
      <DialogContent className="max-w-md sm:p-8" showCloseButton={false}>
        <form
          className="space-y-4"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            onConfirm();
          }}
        >
          <DialogHeader className="space-y-3">
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription className="text-sm leading-6 text-(--secondary)">
              {description}
            </DialogDescription>
          </DialogHeader>
          {children}
          {error ? (
            <div className="notice notice-danger" role="alert">
              <p>{error}</p>
            </div>
          ) : null}
          <div className="flex flex-col-reverse gap-3 pt-2 sm:flex-row sm:justify-end">
            <ShellButton
              disabled={saving}
              onClick={onClose}
              variant="secondary"
            >
              Cancel
            </ShellButton>
            <ShellButton loading={saving} type="submit">
              {saving ? "Saving..." : confirmLabel}
            </ShellButton>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function PersonDialog({
  envelopeId,
  onClose,
  person,
}: {
  envelopeId: string;
  onClose: () => void;
  person?: Person;
}) {
  const { error, saving, send } = useChange(envelopeId);
  const [name, setName] = useState(person?.name ?? "");
  const [email, setEmail] = useState(person?.email ?? "");

  return (
    <ChangeDialog
      confirmLabel={person ? "Save" : "Add"}
      description="They get the finished document and its certificate by email once everyone has signed. Nothing is sent to them before that. The signers are not emailed about it, but the certificate names everyone who gets a copy."
      error={error}
      onClose={onClose}
      onConfirm={() =>
        void send(person ? "PATCH" : "POST", person?.id, { email, name })
      }
      saving={saving}
      title={person ? "Correct who gets a copy" : "Add someone who gets a copy"}
    >
      {(
        [
          ["Name", "text", name, setName],
          ["Email", "email", email, setEmail],
        ] as const
      ).map(([label, type, value, setValue]) => (
        <label className="grid gap-1.5" key={label}>
          <span className="text-[0.8125rem] font-semibold text-(--secondary)">
            {label}
          </span>
          <input
            autoComplete="off"
            autoFocus={label === "Name"}
            className="field-input"
            disabled={saving}
            onChange={(event) => setValue(event.target.value)}
            type={type}
            value={value}
          />
        </label>
      ))}
    </ChangeDialog>
  );
}

/** Change and Remove, on each person who gets a copy. */
export function CopyRecipientActions({
  envelopeId,
  person,
}: {
  envelopeId: string;
  person: Person;
}) {
  const [open, setOpen] = useState<"correct" | "remove" | null>(null);
  const { clearError, error, saving, send } = useChange(envelopeId);

  return (
    <div className="mt-2 flex flex-wrap gap-2">
      <button
        aria-label={`Change ${person.name}, who gets a copy`}
        className="btn-quiet inline-flex min-h-11 items-center gap-1.5 px-3"
        onClick={() => setOpen("correct")}
        type="button"
      >
        <PencilIcon aria-hidden="true" className="size-3.5" strokeWidth={2.4} />
        Change
      </button>
      <button
        aria-label={`Remove ${person.name}, who gets a copy`}
        className="btn-quiet btn-quiet-danger inline-flex min-h-11 items-center gap-1.5 px-3"
        onClick={() => {
          clearError();
          setOpen("remove");
        }}
        type="button"
      >
        <TrashIcon aria-hidden="true" className="size-3.5" strokeWidth={2.4} />
        Remove
      </button>
      {open === "correct" ? (
        <PersonDialog
          envelopeId={envelopeId}
          onClose={() => setOpen(null)}
          person={person}
        />
      ) : null}
      {open === "remove" ? (
        <ChangeDialog
          confirmLabel="Remove"
          description={`${person.name} (${person.email}) is taken off the list, and is not told. Their name stays in the audit trail, also on the certificate that the signers get.`}
          error={error}
          onClose={() => setOpen(null)}
          onConfirm={() => void send("DELETE", person.id)}
          saving={saving}
          title={`Remove ${person.name}?`}
        />
      ) : null}
    </div>
  );
}

/** Adds someone to an envelope that is out for signature. */
export function AddCopyRecipient({ envelopeId }: { envelopeId: string }) {
  const [open, setOpen] = useState(false);

  return (
    <div className="mt-4">
      <button
        className="btn-quiet inline-flex min-h-11 items-center gap-1.5 px-3"
        onClick={() => setOpen(true)}
        type="button"
      >
        <PlusIcon aria-hidden="true" className="size-3.5" strokeWidth={2.4} />
        Add someone who gets a copy
      </button>
      {open ? (
        <PersonDialog envelopeId={envelopeId} onClose={() => setOpen(false)} />
      ) : null}
    </div>
  );
}
