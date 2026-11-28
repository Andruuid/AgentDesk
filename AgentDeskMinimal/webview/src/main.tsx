import { createRoot } from 'react-dom/client';
import { BoardApp } from './BoardApp';
import './board.css';

createRoot(document.getElementById('root')!).render(<BoardApp />);
