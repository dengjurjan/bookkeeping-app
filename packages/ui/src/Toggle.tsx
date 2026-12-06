/** An on/off switch with its label. A real button with role="switch", so it works with the keyboard and is announced as on or off. */
export function Toggle({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button type="button" role="switch" aria-checked={checked} disabled={disabled} className="toggle" onClick={() => onChange(!checked)}>
      <span className="toggle-track" aria-hidden="true"><span className="toggle-knob" /></span>
      <span>{label}</span>
    </button>
  );
}
