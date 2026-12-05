import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { cn } from '@/lib/utils'

/**
 * A role choice in the rows of the Roll back dialog: a radio, the role in 500, and one line on what it can do. Used by
 * the service token and invite dialogs, which differ only in the roles they offer and the words they use.
 */
export function RolePicker<Role extends string>({
  id,
  label,
  roles,
  words,
  value,
  onChange,
  disabled,
}: {
  /** Prefixes the ids, so two pickers on one page can't collide. */
  id: string
  label: string
  roles: readonly Role[]
  words: Record<Role, { name: string; line: string }>
  value: Role
  onChange: (role: Role) => void
  disabled: boolean
}) {
  return (
    <div role="group" aria-labelledby={`${id}-label`}>
      <p id={`${id}-label`} className="t-label mb-1.5">
        {label}
      </p>
      <RadioGroup value={value} onValueChange={(next) => onChange(next as Role)} className="gap-2">
        {roles.map((role) => (
          <label
            key={role}
            htmlFor={`${id}-${role}`}
            data-state={value === role ? 'checked' : 'unchecked'}
            className={cn(
              'flex min-h-14 cursor-default items-start gap-3 rounded-6 border px-3 py-2.5',
              value === role ? 'border-primary bg-selected' : 'border-border hover:bg-hover-raised',
            )}
          >
            <RadioGroupItem id={`${id}-${role}`} value={role} disabled={disabled} className="mt-0.5" />
            <span className="min-w-0 flex-1">
              <span className="t-body block font-medium">{words[role].name}</span>
              <span className="t-secondary block">{words[role].line}</span>
            </span>
          </label>
        ))}
      </RadioGroup>
    </div>
  )
}
