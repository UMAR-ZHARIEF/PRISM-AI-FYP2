export const API_BASE = (import.meta.env.VITE_API_URL || '').replace(/\/+$/, '');
export const AI_API_BASE = (import.meta.env.VITE_AI_API_URL || '').replace(/\/+$/, '');
export const STREAM_URL = import.meta.env.VITE_STREAM_URL || '/stream';
export const apiUrl = (path) => `${API_BASE}${path}`;
export const aiUrl = (path) => `${AI_API_BASE}${path}`;
