// A dialog the browser closes by itself (a second Esc) must be forgotten by the screen, or the button that opened it does nothing next time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useState } from 'react';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { Modal } from '../src/Modal.tsx';
import './harness.tsx';

function Host() {
  const [open, setOpen] = useState(false);
  return <><button onClick={() => setOpen(true)}>Open it</button>{open && <Modal title="Box" onClose={() => setOpen(false)}><p>inside</p></Modal>}</>;
}

test('a dialog closed by the browser is removed, so the opener can open it again', () => {
  render(<Host />);
  fireEvent.click(screen.getByText('Open it'));
  const d = document.querySelector('dialog')!;
  assert.ok(d);
  fireEvent(d, new Event('close'));
  assert.equal(document.querySelector('dialog'), null);
  fireEvent.click(screen.getByText('Open it'));
  assert.ok(document.querySelector('dialog'));
  cleanup();
});
