// Step-up (SEC-5): some actions ask the signed-in person for their OWN password again, even though they are signed in. The engine answers such a
// request with step_up_required (or step_up_failed for a wrong one); the api layer shows this dialog once, then repeats the request with the password.
import { useEffect, useState } from 'react';
import { setStepUpAsk } from './api.ts';
import { Field } from './Field.tsx';
import { Modal, ModalActions } from './Modal.tsx';
import { PasswordInput } from './PasswordInput.tsx';

type Ask = { wrong: boolean; resolve: (pw: string | null) => void };

export function StepUpHost() {
  const [ask, setAsk] = useState<Ask | null>(null);
  const [pw, setPw] = useState('');
  useEffect(() => {
    setStepUpAsk((wrong) => new Promise<string | null>((resolve) => { setPw(''); setAsk({ wrong, resolve }); }));
    return () => setStepUpAsk(null);
  }, []);
  if (!ask) return null;
  const done = (v: string | null) => { ask.resolve(v); setAsk(null); setPw(''); };
  return (
    <Modal title="Confirm it is you" onClose={() => done(null)} dismissible={false} sharp>
      <form id="step-up-form" onSubmit={(e) => { e.preventDefault(); if (pw) done(pw); }}>
        <p className="muted" style={{ marginTop: 0 }}>This can hand the company to someone else, so type your own password again to go on.</p>
        <label className="f">Your password</label>
        <Field bare error={ask.wrong ? 'That is not your password.' : undefined}><PasswordInput autoFocus autoComplete="current-password" style={{ width: '100%' }} value={pw} onChange={(e) => setPw(e.target.value)} /></Field>
        <ModalActions>
          <button type="button" className="btn cancel" onClick={() => done(null)}>Cancel</button>
          <span className="spacer" />
          <button type="submit" form="step-up-form" className="btn primary" disabled={!pw}>Confirm</button>
        </ModalActions>
      </form>
    </Modal>
  );
}
