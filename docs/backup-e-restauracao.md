# Backup e restauração do banco — Hora do Treino

Este documento explica **onde estão os backups** do banco de produção e
**como restaurar** um deles se algo der errado.

---

## 1. As duas camadas de backup

| Camada | Onde fica | Frequência | Guarda | Para que serve |
|---|---|---|---|---|
| Backup do Supabase (plano Pro) | Dentro do Supabase | Diário | 7 dias | Erro recente: restaurar em poucos cliques |
| Backup próprio (GitHub Actions) | Drive `personal.horadotreino` → `app/backup` | Semanal (domingo 03:17) | 90 dias | Desastre maior: conta/projeto Supabase perdido, ou erro descoberto tarde |

O backup próprio é feito pelo arquivo `.github/workflows/backup-banco.yml`.
Os arquivos têm o nome `hdt-backup-AAAA-MM-DD_HHMM.dump.gpg`.

> **O `.gpg` no final significa que o arquivo está criptografado.**
> Sem a senha `BACKUP_PASSPHRASE`, ninguém consegue abrir, nem você.
> Guarde essa senha num gerenciador de senhas, **fora do Google Drive**.

---

## 2. Configuração inicial (feita uma vez)

### 2.1 Connection string do banco → secret `SUPABASE_DB_URL`
1. Supabase → projeto **app-hdt-main** → botão **Connect** (no topo).
2. Escolha **Session pooler** (não use "Direct connection": o GitHub não consegue usá-la).
3. Copie a URL, algo como
   `postgresql://postgres.wvpvnmhkmuysupvniurd:[YOUR-PASSWORD]@aws-0-us-west-2.pooler.supabase.com:5432/postgres`
4. Troque `[YOUR-PASSWORD]` pela senha do banco. Se não souber, redefina em
   Project Settings → Database → **Reset database password**. O app não usa essa
   senha (ele usa as chaves de API), então redefinir não derruba nada.

### 2.2 Token do Google Drive → secret `RCLONE_DRIVE_TOKEN`
1. No Windows, abra o PowerShell e instale o rclone:
   `winget install Rclone.Rclone` (depois feche e abra o PowerShell de novo).
2. Rode: `rclone authorize "drive"`
3. O navegador abre: entre com **personal.horadotreino@gmail.com** e autorize.
4. O PowerShell mostra um texto entre `--->` e `<---End paste`, começando com
   `{"access_token":...}`. Copie **só o trecho `{ ... }`**: esse é o secret.

### 2.3 Senha de criptografia → secret `BACKUP_PASSPHRASE`
Crie uma senha longa (ex.: 5 palavras aleatórias) e salve no gerenciador de senhas.

### 2.4 Cadastrar os 3 secrets no GitHub
GitHub → repositório `app-hdt` → **Settings → Secrets and variables → Actions →
New repository secret**. Crie os três com os nomes exatos acima.

### 2.5 Testar
GitHub → aba **Actions** → "Backup do banco (Supabase -> Google Drive)" →
**Run workflow**. Em ~2–3 minutos deve ficar verde e o arquivo aparece no Drive.
Se falhar, o GitHub manda e-mail e a mensagem de erro aparece no passo que ficou vermelho.

---

## 3. Como restaurar

### Caso A — erro dos últimos 7 dias
Use o backup do próprio Supabase: projeto **app-hdt-main** → **Database →
Backups** → escolha o dia → **Restore**. O app fica fora do ar durante a
restauração (alguns minutos).

### Caso B — usar um backup do Drive
**Regra de ouro: restaure primeiro no banco DEV (ou num projeto novo) e confira.
Nunca restaure direto na produção sem conferir.**

1. Baixe o arquivo `.dump.gpg` do Drive.
2. Descriptografe (precisa do GnuPG; no Windows: `winget install GnuPG.GnuPG`):
   ```
   gpg --decrypt --output backup.dump hdt-backup-AAAA-MM-DD_HHMM.dump.gpg
   ```
   Ele pede a senha `BACKUP_PASSPHRASE`.
3. Veja o que tem dentro, sem restaurar nada:
   ```
   pg_restore --list backup.dump
   ```
4. Restaure **só as tabelas do app** (schema `public`) no destino:
   ```
   pg_restore --dbname "<connection string do destino>" --schema=public \
     --no-owner --no-privileges --clean --if-exists backup.dump
   ```
   - `--clean --if-exists` apaga e recria as tabelas do destino. **Cuidado com o destino.**
   - As contas de login (schema `auth`) também estão no backup. Restaurá-las é
     uma operação delicada: peça ajuda antes.
5. Apague o `backup.dump` descriptografado do computador quando terminar
   (ele tem dados pessoais dos usuários).

---

## 4. Manutenção
- **Uma vez por mês**, confira no Drive se há backups recentes (o mais novo deve
  ter no máximo 7 dias).
- **A cada 3–6 meses**, faça um teste de restauração no banco DEV (Caso B).
  Um backup que nunca foi testado não é garantia.
- Se trocar a senha do banco, atualize o secret `SUPABASE_DB_URL`.
- Se o Google desconectar o rclone (raro), repita o passo 2.2.
