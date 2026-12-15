import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { Toaster } from './Toast.tsx';
import { StepUpHost } from './StepUp.tsx';
import './styles.css';

createRoot(document.getElementById('root')!).render(<><App /><Toaster /><StepUpHost /></>);
