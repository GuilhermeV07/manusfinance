// src/config/api.ts
// Antes apontava pro server.js (http://localhost:3000). Agora não existe
// mais backend próprio: toda chamada para "${API_URL}/api/..." é
// interceptada por src/lib/apiInterceptor.js e respondida via Supabase.
// Mantido como string vazia só para as páginas que ainda montam a URL
// como `${API_URL}/api/...` continuarem funcionando sem precisar editar
// cada uma delas.
export const API_URL = "";
