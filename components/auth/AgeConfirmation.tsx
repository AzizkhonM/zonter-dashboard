import { AGE_POLICY } from "@/lib/policy-acceptance";

type Props = {
  locale: keyof typeof AGE_POLICY.statement;
  checked: boolean;
  onChange: (checked: boolean) => void;
};

/** Shows the published statement itself, never a translated copy of it. */
export default function AgeConfirmation({ locale, checked, onChange }: Props) {
  return (
    <label className="flex cursor-pointer items-start gap-2.5 text-left text-sm text-[var(--text-primary)]">
      <input
        type="checkbox"
        className="mt-0.5 size-4 shrink-0 cursor-pointer accent-[#f97316]"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span>{AGE_POLICY.statement[locale]}</span>
    </label>
  );
}
