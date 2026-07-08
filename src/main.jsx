import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './index.css';
import { IdiomaProvider } from './context/IdiomaContext';
import { installApiInterceptor } from './lib/apiInterceptor';
import { supabase } from './lib/supabaseClient';

// Substitui o backend Express (server.js) por chamadas diretas ao
// Supabase — precisa ser instalado antes de qualquer componente montar,
// já que várias páginas disparam fetch('/api/...') no primeiro render.
installApiInterceptor();

// As páginas continuam checando localStorage.getItem("token") /
// localStorage.getItem("user") pra decidir se redirecionam pro /login
// (era assim que funcionavam com o server.js). Mantemos isso vivo
// espelhando a sessão real do Supabase Auth sempre que ela mudar
// (login, logout, refresh de token, login em outra aba, etc).
async function sincronizarSessaoInicial() {
  const {
    data: { session },
  } = await supabase.auth.getSession();
  await aplicarSessaoNoLocalStorage(session);
}

async function aplicarSessaoNoLocalStorage(session) {
  if (!session) {
    localStorage.removeItem('token');
    localStorage.removeItem('user');
    return;
  }

  localStorage.setItem('token', session.access_token);

  const { data: profile } = await supabase
    .from('profiles')
    .select('*')
    .eq('id', session.user.id)
    .single();

  localStorage.setItem(
    'user',
    JSON.stringify({
      id: session.user.id,
      nome: profile?.nome || '',
      email: session.user.email,
      plano: profile?.plano || 'gratis',
      moedaAtual: profile?.moeda_atual || 'BRL',
    })
  );
}

supabase.auth.onAuthStateChange((_event, session) => {
  aplicarSessaoNoLocalStorage(session);
});

sincronizarSessaoInicial().finally(() => {
  ReactDOM.createRoot(document.getElementById('root')).render(
    <React.StrictMode>
      <IdiomaProvider>
        <App />
      </IdiomaProvider>
    </React.StrictMode>
  );
});
