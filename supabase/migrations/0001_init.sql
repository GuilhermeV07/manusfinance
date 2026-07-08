-- ManusFinance — migração inicial para Supabase
-- Substitui por completo o backend em server.js (Express + usuarios.json).
-- Rode este arquivo no SQL Editor do seu projeto Supabase (ou via `supabase db push`
-- se estiver usando o CLI com este repositório).
--
-- O que este arquivo faz:
--   1. Cria as tabelas: profiles, transacoes, contas_receber, contas_pagar, metas
--   2. Ativa Row Level Security (RLS) em todas — cada usuário só enxerga os
--      próprios dados, o Postgres garante isso, não o frontend.
--   3. Recria em SQL as regras de negócio que hoje vivem no server.js:
--        - moeda é decidida no cadastro e nunca muda depois (nem no PATCH)
--        - toda transação/conta/meta nova herda a moeda atual do usuário,
--          nunca confiando num campo "moeda" vindo do client
--        - plano grátis: máximo de 3 metas simultâneas
--        - perfil é criado automaticamente quando alguém se registra via
--          Supabase Auth (equivalente ao POST /api/register)

-- =========================================================
-- EXTENSÕES
-- =========================================================
create extension if not exists "pgcrypto";

-- =========================================================
-- TABELA: profiles
-- Guarda os dados de app que não vivem em auth.users (nome, plano, moeda).
-- =========================================================
create table if not exists public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  nome text not null default '',
  email text not null,
  plano text not null default 'gratis' check (plano in ('gratis', 'premium')),
  moeda_atual text not null default 'BRL' check (moeda_atual in ('BRL', 'USD', 'EUR', 'GBP')),
  created_at timestamptz not null default now()
);

alter table public.profiles enable row level security;

create policy "profiles_select_own"
  on public.profiles for select
  using (auth.uid() = id);

create policy "profiles_update_own"
  on public.profiles for update
  using (auth.uid() = id)
  with check (auth.uid() = id);

-- 🛑 Moeda travada definitivamente: espelha a rota
-- `PATCH /api/usuario/moeda` do server.js, que sempre retornava 403.
-- Aqui a trava é reforçada no banco: se alguém tentar mudar moeda_atual
-- depois de já criada, a transação inteira falha.
create or replace function public.lock_moeda_atual()
returns trigger
language plpgsql
as $$
begin
  if new.moeda_atual is distinct from old.moeda_atual then
    raise exception 'A moeda da conta é definida no cadastro e não pode ser alterada. Para usar outra moeda, crie uma nova conta.'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_lock_moeda_atual on public.profiles;
create trigger trg_lock_moeda_atual
  before update on public.profiles
  for each row execute function public.lock_moeda_atual();

-- Cria o profile automaticamente quando um usuário se registra pelo
-- Supabase Auth (equivalente ao POST /api/register do server.js).
-- Espera receber nome/plano/moeda em auth.users.raw_user_meta_data,
-- que é o que supabase.auth.signUp({ options: { data: {...} } }) grava.
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer set search_path = public
as $$
declare
  plano_final text;
  moeda_final text;
begin
  plano_final := case
    when (new.raw_user_meta_data ->> 'plano') in ('gratis', 'premium')
      then new.raw_user_meta_data ->> 'plano'
    else 'gratis'
  end;

  moeda_final := case
    when (new.raw_user_meta_data ->> 'moeda') in ('BRL', 'USD', 'EUR', 'GBP')
      then new.raw_user_meta_data ->> 'moeda'
    else 'BRL'
  end;

  insert into public.profiles (id, nome, email, plano, moeda_atual)
  values (
    new.id,
    coalesce(new.raw_user_meta_data ->> 'nome', ''),
    new.email,
    plano_final,
    moeda_final
  )
  on conflict (id) do nothing;

  return new;
end;
$$;

drop trigger if exists trg_handle_new_user on auth.users;
create trigger trg_handle_new_user
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- =========================================================
-- Helper: pega a moeda atual do usuário logado.
-- Usado pelos triggers abaixo pra nunca confiar em "moeda" vinda do client.
-- =========================================================
create or replace function public.moeda_atual_do_usuario()
returns text
language sql
security definer set search_path = public
stable
as $$
  select moeda_atual from public.profiles where id = auth.uid();
$$;

-- =========================================================
-- TABELA: transacoes
-- =========================================================
create table if not exists public.transacoes (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  tipo text not null check (tipo in ('deposito', 'saque', 'transferenciaEntrada', 'transferenciaSaida')),
  valor numeric(14, 2) not null check (valor > 0),
  moeda text not null,
  descricao text not null default '',
  data date not null default current_date,
  categoria text not null default 'Geral',
  created_at timestamptz not null default now()
);

alter table public.transacoes enable row level security;

create policy "transacoes_select_own" on public.transacoes for select using (auth.uid() = user_id);
create policy "transacoes_insert_own" on public.transacoes for insert with check (auth.uid() = user_id);
create policy "transacoes_update_own" on public.transacoes for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "transacoes_delete_own" on public.transacoes for delete using (auth.uid() = user_id);

create index if not exists idx_transacoes_user_data on public.transacoes (user_id, data);

-- Nunca confia em user_id/moeda vindos do client — o servidor (aqui, o
-- Postgres) sempre decide com base em quem está autenticado.
create or replace function public.set_transacao_defaults()
returns trigger
language plpgsql
security definer set search_path = public
as $$
begin
  new.user_id := auth.uid();
  new.moeda := public.moeda_atual_do_usuario();
  return new;
end;
$$;

drop trigger if exists trg_set_transacao_defaults on public.transacoes;
create trigger trg_set_transacao_defaults
  before insert on public.transacoes
  for each row execute function public.set_transacao_defaults();

-- Na edição, moeda NUNCA muda (mesma regra do server.js: o item foi criado
-- numa moeda e continua nela).
create or replace function public.keep_transacao_moeda()
returns trigger
language plpgsql
as $$
begin
  new.moeda := old.moeda;
  new.user_id := old.user_id;
  return new;
end;
$$;

drop trigger if exists trg_keep_transacao_moeda on public.transacoes;
create trigger trg_keep_transacao_moeda
  before update on public.transacoes
  for each row execute function public.keep_transacao_moeda();

-- =========================================================
-- TABELA: contas_receber
-- =========================================================
create table if not exists public.contas_receber (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  cliente text not null,
  valor numeric(14, 2) not null check (valor > 0),
  moeda text not null,
  vencimento date not null,
  descricao text not null default '',
  status text not null default 'pendente' check (status in ('pendente', 'pago')),
  data_recebimento date,
  data_ultima_cobranca date,
  created_at timestamptz not null default now()
);

alter table public.contas_receber enable row level security;

create policy "contas_receber_select_own" on public.contas_receber for select using (auth.uid() = user_id);
create policy "contas_receber_insert_own" on public.contas_receber for insert with check (auth.uid() = user_id);
create policy "contas_receber_update_own" on public.contas_receber for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "contas_receber_delete_own" on public.contas_receber for delete using (auth.uid() = user_id);

create or replace function public.set_conta_receber_defaults()
returns trigger
language plpgsql
security definer set search_path = public
as $$
begin
  new.user_id := auth.uid();
  new.moeda := public.moeda_atual_do_usuario();
  return new;
end;
$$;

drop trigger if exists trg_set_conta_receber_defaults on public.contas_receber;
create trigger trg_set_conta_receber_defaults
  before insert on public.contas_receber
  for each row execute function public.set_conta_receber_defaults();

create or replace function public.keep_conta_receber_moeda()
returns trigger
language plpgsql
as $$
begin
  new.moeda := old.moeda;
  new.user_id := old.user_id;
  -- espelha a regra do server.js: não dá pra editar uma conta já paga
  if old.status = 'pago' and (
    new.cliente is distinct from old.cliente or
    new.valor is distinct from old.valor or
    new.vencimento is distinct from old.vencimento
  ) then
    raise exception 'Não é possível editar um ganho já recebido';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_keep_conta_receber_moeda on public.contas_receber;
create trigger trg_keep_conta_receber_moeda
  before update on public.contas_receber
  for each row execute function public.keep_conta_receber_moeda();

-- =========================================================
-- TABELA: contas_pagar
-- =========================================================
create table if not exists public.contas_pagar (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  titulo text not null,
  tipo text not null default 'geral',
  valor numeric(14, 2) not null check (valor > 0),
  moeda text not null,
  vencimento date not null,
  descricao text not null default '',
  status text not null default 'pendente' check (status in ('pendente', 'pago')),
  data_pagamento date,
  data_criacao date not null default current_date,
  created_at timestamptz not null default now()
);

alter table public.contas_pagar enable row level security;

create policy "contas_pagar_select_own" on public.contas_pagar for select using (auth.uid() = user_id);
create policy "contas_pagar_insert_own" on public.contas_pagar for insert with check (auth.uid() = user_id);
create policy "contas_pagar_update_own" on public.contas_pagar for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "contas_pagar_delete_own" on public.contas_pagar for delete using (auth.uid() = user_id);

create or replace function public.set_conta_pagar_defaults()
returns trigger
language plpgsql
security definer set search_path = public
as $$
begin
  new.user_id := auth.uid();
  new.moeda := public.moeda_atual_do_usuario();
  return new;
end;
$$;

drop trigger if exists trg_set_conta_pagar_defaults on public.contas_pagar;
create trigger trg_set_conta_pagar_defaults
  before insert on public.contas_pagar
  for each row execute function public.set_conta_pagar_defaults();

create or replace function public.keep_conta_pagar_moeda()
returns trigger
language plpgsql
as $$
begin
  new.moeda := old.moeda;
  new.user_id := old.user_id;
  if old.status = 'pago' and (
    new.titulo is distinct from old.titulo or
    new.valor is distinct from old.valor or
    new.vencimento is distinct from old.vencimento
  ) then
    raise exception 'Não é possível editar um gasto já pago';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_keep_conta_pagar_moeda on public.contas_pagar;
create trigger trg_keep_conta_pagar_moeda
  before update on public.contas_pagar
  for each row execute function public.keep_conta_pagar_moeda();

-- =========================================================
-- TABELA: metas
-- =========================================================
create table if not exists public.metas (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  titulo text not null,
  valor_alvo numeric(14, 2) not null check (valor_alvo > 0),
  valor_atual numeric(14, 2) not null default 0,
  data_meta date not null,
  descricao text not null default '',
  moeda text not null,
  data_criacao date not null default current_date,
  created_at timestamptz not null default now()
);

alter table public.metas enable row level security;

create policy "metas_select_own" on public.metas for select using (auth.uid() = user_id);
create policy "metas_insert_own" on public.metas for insert with check (auth.uid() = user_id);
create policy "metas_update_own" on public.metas for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "metas_delete_own" on public.metas for delete using (auth.uid() = user_id);

-- Plano grátis: até 3 metas simultâneas. Reforça no banco a mesma regra
-- que existia em POST /api/metas no server.js (LIMITE_METAS_GRATIS).
create or replace function public.enforce_metas_limit()
returns trigger
language plpgsql
security definer set search_path = public
as $$
declare
  plano_usuario text;
  total_metas int;
begin
  select plano into plano_usuario from public.profiles where id = auth.uid();

  if plano_usuario = 'gratis' then
    select count(*) into total_metas from public.metas where user_id = auth.uid();
    if total_metas >= 3 then
      raise exception 'O plano grátis permite até 3 metas. Faça upgrade para o Premium para criar metas ilimitadas.'
        using errcode = 'P0001';
    end if;
  end if;

  new.user_id := auth.uid();
  new.moeda := public.moeda_atual_do_usuario();
  return new;
end;
$$;

drop trigger if exists trg_enforce_metas_limit on public.metas;
create trigger trg_enforce_metas_limit
  before insert on public.metas
  for each row execute function public.enforce_metas_limit();

create or replace function public.keep_meta_moeda()
returns trigger
language plpgsql
as $$
begin
  new.moeda := old.moeda;
  new.user_id := old.user_id;
  return new;
end;
$$;

drop trigger if exists trg_keep_meta_moeda on public.metas;
create trigger trg_keep_meta_moeda
  before update on public.metas
  for each row execute function public.keep_meta_moeda();

-- =========================================================
-- Fim da migração.
-- Depois de rodar isto, vá em Authentication > Settings no painel do
-- Supabase e (recomendado para dev) desative "Confirm email", ou o
-- fluxo de registro vai pedir confirmação por e-mail antes do primeiro
-- login funcionar — ver README para detalhes.
-- =========================================================
