// src/lib/supabaseClient.js
// Cliente único do Supabase, usado por toda a aplicação (substitui o
// antigo server.js). As credenciais vêm de variáveis de ambiente do Vite —
// veja o .env.example na raiz do projeto.
import { createClient } from "@supabase/supabase-js";

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL;
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY;

if (!supabaseUrl || !supabaseAnonKey) {
  console.error(
    "⚠️ VITE_SUPABASE_URL e/ou VITE_SUPABASE_ANON_KEY não estão definidos. " +
      "Copie .env.example para .env e preencha com os dados do seu projeto Supabase."
  );
}

export const supabase = createClient(supabaseUrl, supabaseAnonKey, {
  auth: {
    persistSession: true,
    autoRefreshToken: true,
    detectSessionInUrl: true,
  },
});
