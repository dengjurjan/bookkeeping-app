/** An on/off switch with its label. A real button with role="switch", so it works with the keyboard and is announced as on or off. */
export function Toggle({ checked, onChange, label, disabled, labelFirst, id }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean; id?: string; /** put the words before the switch instead of after it */ labelFirst?: boolean }) {
  return (
    <button type="button" id={id} role="switch" aria-checked={checked} disabled={disabled} className="toggle" onClick={() => onChange(!checked)}>
      {labelFirst && <span>{label}</span>}
      <span className="toggle-track" aria-hidden="true"><span className="toggle-knob" /></span>
      {!labelFirst && <span>{label}</span>}
    </button>
  );
}
