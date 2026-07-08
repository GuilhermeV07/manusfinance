# Migração para Supabase — guia de configuração

Este projeto não usa mais `server.js` (Express + `usuarios.json`). Todo o
backend agora é o Supabase: Postgres (com Row Level Security) para os
dados e Supabase Auth para login/registro.

## O que mudou

- **Removidos:** `server.js`, `auth.js`, `usuarios.json`, e as
  dependências `express`, `jsonwebtoken`, `bcrypt`, `cors` do
  `package.json`.
- **Adicionado:** `@supabase/supabase-js`, `supabase/migrations/0001_init.sql`
  (schema do banco), `src/lib/supabaseClient.js`, `src/lib/apiInterceptor.js`.
- **Nenhuma página React foi reescrita.** Todas continuam chamando
  `fetch(\`${API_URL}/api/...\`)` exatamente como antes. O que mudou é que
  `src/lib/apiInterceptor.js` intercepta essas chamadas e responde usando o
  Supabase, no mesmo formato JSON que o `server.js` sempre devolveu. É por
  isso que dá pra trocar o backend inteiro sem tocar em Dashboard, Receitas,
  Despesas, ContasPagar, ContasReceber, MetasFinanceiras, Relatorios, etc.
- `locales/` foi movido para `public/locales/` (antes era servido pelo
  Express via `express.static`; agora é servido como arquivo estático pelo
  Vite).

## Passo a passo

### 1. Rode a migration no seu projeto Supabase

No painel do Supabase → **SQL Editor** → cole o conteúdo de
`supabase/migrations/0001_init.sql` → **Run**.

Isso cria as tabelas `profiles`, `transacoes`, `contas_receber`,
`contas_pagar`, `metas`, ativa RLS em todas (cada usuário só vê os
próprios dados) e recria em SQL as regras que existiam no `server.js`:
moeda travada após o cadastro, limite de 3 metas no plano grátis, etc.

### 2. Configure a autenticação

Em **Authentication → Sign In / Providers**, confirme que **Email** está
habilitado.

Em **Authentication → Sign In / Providers → Email**, para testar
localmente sem precisar confirmar e-mail a cada cadastro, desative
**"Confirm email"** (em produção, avalie deixar ativado — o app já lida
com os dois casos, mas com confirmação ativa o usuário só consegue
logar depois de clicar no link recebido por e-mail).

### 3. Variáveis de ambiente

```
cp .env.example .env
```

Preencha `VITE_SUPABASE_URL` e `VITE_SUPABASE_ANON_KEY` com os valores de
**Project Settings → API** no painel do Supabase.

### 4. Instale e rode

```
npm install
npm run dev
```

Não existe mais `npm run start` — não há nenhum processo de servidor
para rodar. `npm run dev` (Vite) e `npm run build` já são autossuficientes.

### 5. Deploy

Como o app agora é 100% estático (SPA + Supabase), pode publicar em
qualquer host de arquivos estáticos (Vercel, Netlify, etc.) — o
`vercel.json` já existente com o rewrite de SPA continua válido. Só
lembre de configurar `VITE_SUPABASE_URL` e `VITE_SUPABASE_ANON_KEY` nas
variáveis de ambiente do provedor de hospedagem.

## Limitações conhecidas / pontos de atenção

- **Sem conversão de moeda entre chamadas antigas:** igual ao
  comportamento original — a moeda é decidida no cadastro e nunca muda.
- **Regras de negócio críticas reforçadas no banco:** o limite de metas
  do plano grátis e a trava de moeda são impostos por *triggers* no
  Postgres, não só no JavaScript do navegador — então mesmo que alguém
  tente burlar a interface e chamar o Supabase diretamente, o banco
  recusa.
- **RLS é a única linha de defesa de acesso a dados** (não há mais um
  servidor no meio). Toda tabela sensível já está com RLS ativo e
  políticas restringindo `user_id = auth.uid()` — não desative RLS em
  nenhuma tabela nova que você adicionar.
- Se quiser lógica de negócio mais elaborada/sensível no futuro (ex:
  webhooks de pagamento, envio de e-mail), o caminho recomendado é
  Supabase Edge Functions, não trazer de volta um servidor Express.
