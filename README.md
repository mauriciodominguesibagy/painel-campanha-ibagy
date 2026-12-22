# Painel de campanhas de e-mail

Este projeto permite criar campanhas de e-mail pelo navegador. Ele divide os destinatários em grupos, guarda o trabalho no PostgreSQL, envia os grupos pelo RabbitMQ e usa o SMTP relay do Google Workspace para entregar as mensagens ao Google.

## Entenda os componentes

- **Painel e API:** o painel é a página que você usa. A API recebe as campanhas e mostra o histórico.
- **PostgreSQL:** guarda campanhas, destinatários, anexos e resultados. Esses dados continuam disponíveis após reiniciar os serviços.
- **RabbitMQ:** mantém os trabalhos de envio em filas até um worker processá-los.
- **Worker:** busca trabalhos nas filas e envia os e-mails.
- **SMTP relay do Google:** recebe as mensagens do app e encaminha o envio. O app não guarda a senha das caixas de e-mail.

O Docker Compose inicia quatro serviços: API, worker, PostgreSQL e RabbitMQ.

> Os limites locais do app servem para evitar excesso de envios. Eles não aumentam nem substituem os limites definidos pelo Google. Envie somente para listas autorizadas e siga as regras de consentimento, descadastro e reclamações da sua organização.

## Documentação da API

O contrato OpenAPI 3.1 está em [openapi.yaml](./openapi.yaml). Ele descreve as rotas, os formatos JSON e multipart, os erros e os métodos de autenticação. Pode ser importado em ferramentas compatíveis com OpenAPI para explorar os endpoints.

Para um exemplo de envio por linha de comando com urgência, banner, anexos e imagens inline, consulte [scripts/create-campaign.js](./scripts/create-campaign.js). Edite os valores do objeto `campaign` e execute `node scripts/create-campaign.js` na pasta do projeto. A assinatura Gmail é configurada no servidor e aplicada pelo worker conforme o remetente.

No HTML enviado pela API ou pelo script, use estilos CSS inline. A sanitização preserva estilos básicos seguros em elementos como `div`, títulos, parágrafos e `span` (cor, fonte, tamanho, alinhamento e espaçamento entre linhas). Blocos `<style>`, classes CSS e propriedades fora da lista permitida são removidos.

Para auditar os envios, operadores autenticados pelo Google podem consultar `GET /api/audit/dispatches`. A rota retorna contagens globais por estado, destinatários paginados, eventos dead-letter arquivados e a quantidade de mensagens que ainda aguardam em `campaign.dead`. `accepted` significa aceito pelo relay SMTP, não confirmação de entrega. Os estados dos destinatários são o estado atual e podem mudar durante novas tentativas; não são um histórico imutável de cada tentativa. Os metadados dead-letter passam a ser arquivados após atualizar API e worker com esta versão; mensagens que já estavam na fila não são importadas automaticamente, e o corpo bruto delas não é exposto pela rota.

Para uma explicação detalhada da arquitetura, dos arquivos e do fluxo de envio, além das configurações de DNS, Google Workspace e OAuth, consulte o [Guia completo do projeto](docs/GUIA_COMPLETO.md).

## O que você precisa

- Docker com Docker Compose.
- Node.js 20 ou mais recente para executar os testes.
- Uma conta Google Workspace e acesso de administrador para configurar o relay SMTP.
- Para enviar e-mails em produção, um servidor com endereço IP público de saída estável.

## Configurar o Google Workspace

### 1. Permitir o envio pelo SMTP relay

No Admin Console, abra **Apps → Google Workspace → Gmail → Roteamento → Serviço de redirecionamento SMTP**. Configure o serviço para:

- aceitar conexões somente do IP público do servidor;
- exigir TLS;
- permitir apenas os endereços de remetente aprovados.

O app conecta a `smtp-relay.gmail.com:587` e exige STARTTLS. Não é configurada uma senha SMTP: o Google autoriza o servidor pelo IP cadastrado.

O IP de saída do servidor precisa ser igual ao IP cadastrado no Workspace. O Docker Compose local não fornece um IP fixo. Por isso, o envio real pode não funcionar no computador local; use uma hospedagem com IP de saída estável e autorize esse IP no Google Workspace.

### 2. Configurar o login do painel

1. No Google Cloud, crie um OAuth Client ID do tipo Web.
2. Cadastre a origem do painel, por exemplo `http://localhost:9751` para teste local com a configuração atual. Em produção, use a origem HTTPS real.
3. Configure estas variáveis no `.env`:
   - `GOOGLE_OAUTH_CLIENT_ID`: o Client ID criado.
   - `GOOGLE_WORKSPACE_DOMAIN`: o domínio da organização.
   - `DASHBOARD_ALLOWED_USERS`: os e-mails das pessoas autorizadas a usar o painel.
4. Em `AUTHORIZED_SENDERS`, coloque os endereços que poderão aparecer como remetente.

Estar no domínio da empresa não é suficiente para acessar o painel: o e-mail também precisa estar em `DASHBOARD_ALLOWED_USERS`. Cada remetente precisa estar autorizado no Google Workspace. O app não pede nem armazena a senha desses remetentes.

Após o login, o token do Google fica em `sessionStorage` para restaurar a sessão ao atualizar a página na mesma aba. Ele é removido ao sair ou fechar a aba e continua sujeito à validade limitada do token emitido pelo Google; quando expirar, será necessário entrar novamente. Como qualquer token disponível ao JavaScript, ele pode ser acessado por código executado na origem do painel.

### 3. Opcional: autenticar automações sem login Google

Para permitir que um script crie campanhas sem uma sessão do painel, gere um segredo aleatório e configure-o como `API_AUTOMATION_TOKEN` no `.env` da API:

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
```

Use o valor gerado como segredo e execute `docker compose up -d --build api worker` para aplicar a configuração. A variável pode ficar vazia para desativar esse método. O token autoriza **somente** `POST /api/campaigns`; consultas, inclusive histórico e status, continuam exigindo um ID token Google de um usuário autorizado. Campanhas criadas pelo token ficam identificadas como `api-automation`.

O token não expira automaticamente e é compartilhado por quem o utilizar. Armazene-o em um gerenciador de segredos tanto no servidor quanto no ambiente da automação, não o inclua no código-fonte, em logs ou em argumentos de linha de comando. Para revogá-lo/rotacioná-lo, substitua `API_AUTOMATION_TOKEN` no `.env` da API e recrie os serviços `api` e `worker`; o valor anterior deixa de ser aceito. Use HTTPS fora do computador local.

Exemplo de chamada em PowerShell, supondo que a automação forneça o segredo em `API_AUTOMATION_TOKEN`. O exemplo usa a porta 9751 publicada no Compose atual; ajuste a URL se sua porta for outra:

```powershell
$headers = @{
  Authorization = "Bearer $env:API_AUTOMATION_TOKEN"
  "Idempotency-Key" = [guid]::NewGuid().ToString()
}
Invoke-RestMethod -Method Post -Uri "http://localhost:9751/api/campaigns" `
  -Headers $headers -ContentType "application/json" -Body $body
```

`$body` deve conter o payload JSON documentado em `openapi.yaml`; preserve o mesmo `Idempotency-Key` ao repetir uma chamada após uma falha de rede.

### 4. Opcional: usar a assinatura já configurada no Gmail

Por padrão, essa opção fica desligada. Quando ativada, o worker busca a assinatura HTML da caixa correspondente ao remetente e acrescenta essa assinatura ao HTML da campanha.

Para ativá-la:

1. Ative a Gmail API no Google Cloud e crie uma conta de serviço com delegação de domínio.
2. No Admin Console, autorize o Client ID da conta de serviço com o escopo `https://www.googleapis.com/auth/gmail.settings.basic`.
3. Configure `GOOGLE_GMAIL_SIGNATURES_ENABLED=true`, `GOOGLE_SERVICE_ACCOUNT_EMAIL` e `GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY`.
4. Se o endereço usado como remetente for um alias de outra caixa, configure `GMAIL_SIGNATURE_MAILBOXES` no formato `alias@dominio.com=usuario@dominio.com`. Separe vários pares por vírgula.

**Atenção:** esse escopo permite consultar e alterar várias configurações básicas do Gmail, não apenas a assinatura. A autorização deve ser revisada e feita pelo administrador do Workspace. Guarde a chave privada em um gerenciador de segredos e nunca a envie ao Git. Se a integração estiver desligada, informe a assinatura manualmente no campo HTML. Se estiver ligada e o worker não conseguir obter a assinatura necessária, a campanha falha em vez de enviá-la sem assinatura.

## Iniciar localmente

1. Copie `.env.example` para um arquivo chamado `.env`.
2. Troque as senhas de exemplo do PostgreSQL e do RabbitMQ por senhas fortes e aleatórias. Mantenha `DATABASE_URL` e `AMQP_URL` de acordo com essas senhas.
3. Preencha as configurações de login e os endereços permitidos explicados acima.
4. Na pasta do projeto, execute:

```sh
docker compose up --build
```

Abra `http://localhost:9751` no navegador. `PORT` define a porta interna da API e, na configuração atual, está alinhada com a publicação `9751:9751` e o healthcheck do Compose. Se alterar `PORT`, ajuste também a porta do serviço e o healthcheck em `docker-compose.yml`, além da origem OAuth. O Compose não publica as portas do PostgreSQL nem do RabbitMQ no computador.

Para encerrar os serviços, use `docker compose down`. **Não use `docker compose down -v` se quiser manter as campanhas e os dados locais**, pois a opção `-v` remove os volumes persistentes.

Para executar os testes:

```sh
npm ci
npm test
```

## Criar e enviar uma campanha

1. Entre com uma conta listada em `DASHBOARD_ALLOWED_USERS`.
2. Em **Enviar como**, escolha um remetente autorizado.
3. Escolha a urgência **Baixa**, **Normal** ou **Urgente**. A prioridade é aplicada entre campanhas do mesmo remetente que ainda aguardam publicação; o tempo de espera aumenta gradualmente a prioridade de campanhas menos urgentes para evitar que fiquem indefinidamente na fila. O worker mantém o processamento por remetente em sequência. A urgência não altera as cotas do Google, não interrompe um lote em andamento e não define a prioridade na caixa de entrada.
4. Informe o assunto e escreva a mensagem no editor visual. Use a barra para aplicar negrito, itálico, sublinhado, listas, títulos, tamanho e tipo de fonte, links e cores; clique numa cor para usá-la no próximo texto ou selecione um trecho para formatar o que já escreveu. A área de edição permite visualizar mais conteúdo enquanto escreve. **Inserir banner** aceita uma URL HTTPS pública; alguns clientes de e-mail bloqueiam imagens externas até o destinatário permitir a exibição. O app também gera uma versão em texto simples automaticamente.
5. Se necessário, anexe arquivos ou insira imagens locais no corpo pelo botão **Inserir imagem**. Anexos e imagens inline compartilham o limite de até 5 arquivos e 15 MB no total. Imagens inline aceitam JPG, JPEG e PNG; elas são incorporadas ao e-mail por CID e não precisam estar hospedadas em um serviço web.
6. Cole os destinatários. Separe os endereços por linha, espaço, vírgula ou ponto e vírgula.
7. Confirme a autorização da lista e envie a campanha.

Em chamadas diretas para `POST /api/campaigns`, o campo opcional `urgency` aceita `low`, `normal` ou `urgent`; se omitido, usa `normal`.

O painel remove endereços repetidos. Os destinatários são divididos em grupos de até 100 por envio. Cada grupo é enviado em **BCC** (cópia oculta): os destinatários não veem os endereços uns dos outros. O Google ainda recebe e contabiliza cada endereço.

O app usa uma chave para reconhecer o reenvio da mesma solicitação, por exemplo, após uma falha de rede. Isso evita criar uma campanha duplicada quando a API recebe novamente a mesma solicitação.

## O que acontece depois que você clica em enviar

1. **A API confere o pedido.** Verifica o acesso do operador, o remetente, os endereços, o conteúdo, a confirmação de autorização e os limites dos anexos.
2. **O PostgreSQL guarda o trabalho.** Registra a campanha, os destinatários, os grupos de envio e os anexos.
3. **A API coloca cada grupo no RabbitMQ.** Primeiro, o pedido fica registrado em uma tabela chamada *outbox*. A API publica esse pedido na fila e só o marca como publicado depois que o RabbitMQ confirma o recebimento. Assim, um reinício não apaga uma campanha que ainda precisa ser publicada.
4. **O worker pega um grupo da fila.** Antes de enviar, confere se o grupo não foi concluído, se o remetente pode enviar naquele momento e se ainda há cota local disponível.
5. **O worker envia pelo Google.** Conecta ao SMTP relay usando TLS e envia os endereços em BCC.
6. **O resultado é salvo.** O app atualiza o estado de cada destinatário e da campanha no PostgreSQL.
7. **O painel mostra o andamento.** Atualiza as campanhas e as cotas automaticamente. Para ver a lista de destinatários de uma campanha, abra a campanha; a lista é carregada em páginas de até 100 endereços.

### Consultar auditoria

No painel, entre com uma conta Google autorizada e clique em **Auditoria de envios**, ao lado do histórico de campanhas. A tela mostra contagens globais, filtra e pagina destinatários, lista eventos dead-letter arquivados e informa quantas mensagens aguardam na fila.

Para uma falha terminal, use **Reenviar** na linha do destinatário depois de corrigir a causa (por exemplo, configurar a assinatura Gmail). A ação reprocessa somente aquele destinatário com o conteúdo e os anexos originais; destinatários já aceitos não são reenviados. O botão fica disponível quando o lote terminou em falha ou parcial. A auditoria mantém a marca **Reenviado Nx** e o horário do último reenvio mesmo depois de atualizar o status. O reenvio é enfileirado e pode falhar novamente se a causa não tiver sido corrigida.

Também é possível consultar a rota diretamente pela API:

Use um ID token Google de um operador autorizado; `API_AUTOMATION_TOKEN` autoriza apenas a criação de campanhas. Exemplo PowerShell:

```powershell
$headers = @{ Authorization = "Bearer $googleIdToken" }
Invoke-RestMethod -Uri "http://localhost:9751/api/audit/dispatches?status=all&limit=100" `
  -Headers $headers
```

O retorno inclui `summary` com contagens de `queued`, `processing`, `accepted` e `rejected`; `recipients` e `deadLetters` são páginas independentes, cada uma com seu próprio cursor (`recipientCursor` e `deadLetterCursor`). Repita a chamada passando `nextCursor` no parâmetro correspondente enquanto `hasMore` for `true`. `deadLetterQueue.messagesReady` é a contagem atual, sem consumir mensagens do RabbitMQ; os eventos detalhados registrados pela aplicação não guardam o corpo bruto do trabalho.

O campo `recipients[].can_resend` indica se aquele destinatário pode ser reenfileirado. O painel usa `POST /api/audit/dispatches/{recipientId}/resend`, autenticado com ID token Google, para fazer isso.

Para habilitar a rota e o arquivo de metadados dead-letter, atualize API e worker: `docker compose up -d --build api worker`. O esquema do PostgreSQL é atualizado na inicialização; não remova os volumes.

## Como entender os estados

- **Na fila:** o grupo ou destinatário ainda aguarda processamento.
- **Em processamento / enviando:** um worker está trabalhando no grupo.
- **Aceito pelo relay:** o Google aceitou a mensagem para continuar o processamento.
- **Parcial:** alguns destinatários tiveram sucesso e outros foram recusados.
- **Falhou:** o envio não pôde ser concluído.

**“Aceito pelo relay” não confirma entrega na caixa de entrada.** O app não recebe do Google eventos de entrega, devolução (bounce) ou reclamação.

Erros temporários podem ser tentados novamente com atraso. Se o Google aceitar alguns destinatários e recusar temporariamente outros, o app tenta novamente apenas os que continuam pendentes; não repete os já aceitos. Erros permanentes, remetentes que deixaram de ser autorizados e tentativas esgotadas aparecem como falha. Mensagens inválidas ou não autorizadas vão para a fila `campaign.dead`, que deve ser monitorada.

O sistema foi feito para recuperar trabalhos após reinícios, mas não consegue garantir envio exatamente uma única vez: se o Google aceitar uma mensagem e o processo cair antes de salvar a confirmação, ela poderá ser reenviada. Esse comportamento é chamado de processamento *at-least-once*.

## Filas, paralelismo e limites

- Cada remetente autorizado tem sua própria fila. Grupos do mesmo remetente são processados em sequência; remetentes diferentes podem ser processados em paralelo por mais de um worker.
- O PostgreSQL guarda a trava e o próximo horário permitido de cada remetente. Isso ajuda vários workers a respeitar o intervalo entre envios, inclusive após uma reinicialização.
- O intervalo entre grupos do mesmo remetente é definido por `SENDER_BATCH_DELAY_MS`. No ambiente informado, está em 11.000 ms (11 segundos); o valor de referência em `.env.example` continua em 5.000 ms.
- `WORKER_CONCURRENCY=2` permite até dois trabalhos simultâneos por worker neste ambiente. Isso não permite processar em paralelo dois grupos do mesmo remetente.
- Os limites locais padrão são 8.000 destinatários por remetente em 24 horas, 250.000 por organização em 10 minutos e 4.000.000 por organização em 24 horas.
- O limite local considera as tentativas e as novas tentativas. Portanto, uma tentativa que falhou ainda pode consumir parte do limite local.
- O Google pode aplicar limites menores ou diferentes conforme a conta e o uso. As cotas locais são apenas uma proteção adicional e não garantem que o Google aceite todos os envios.

Consulte os [limites atuais do SMTP relay do Google Workspace](https://knowledge.workspace.google.com/admin/gmail/advanced/route-outgoing-smtp-relay-messages-through-google?hl=pt-br). Os valores publicados pelo Google podem mudar e não são uma garantia de capacidade para cada organização.

## Variáveis mais usadas

| Variável | Para que serve |
|---|---|
| `PORT` | Porta interna em que a API escuta; alinhe com as portas e o healthcheck do Compose. |
| `DATABASE_URL`, `AMQP_URL` | Endereços de conexão com PostgreSQL e RabbitMQ; as credenciais devem corresponder às variáveis desses serviços. |
| `POSTGRES_PASSWORD`, `RABBITMQ_USER`, `RABBITMQ_PASSWORD` | Credenciais dos serviços de banco e fila. |
| `GOOGLE_OAUTH_CLIENT_ID` | Identifica o login Google do painel. |
| `GOOGLE_WORKSPACE_DOMAIN` | Define o domínio Workspace aceito. |
| `DASHBOARD_ALLOWED_USERS` | Lista quem pode entrar no painel. |
| `AUTHORIZED_SENDERS` | Lista os endereços que podem ser usados como remetente. |
| `API_AUTOMATION_TOKEN` | Segredo opcional para autorizar somente a criação de campanhas pela API. |
| `SMTP_RELAY_HOST`, `SMTP_RELAY_PORT` | Endereço e porta do relay Google. |
| `GOOGLE_GMAIL_SIGNATURES_ENABLED` | Ativa ou desativa a busca de assinatura Gmail. |
| `GOOGLE_SERVICE_ACCOUNT_EMAIL`, `GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY` | Credenciais da conta de serviço usadas para consultar assinaturas; mantenha a chave privada em segredo. |
| `GMAIL_SIGNATURE_MAILBOXES` | Mapeia aliases de remetente para a caixa do Workspace que contém a assinatura. |
| `BATCH_SIZE` | Quantidade máxima por grupo; não pode passar de 100. |
| `CAMPAIGN_MAX_RECIPIENTS` | Máximo de destinatários únicos por campanha. |
| `CAMPAIGN_ATTACHMENT_MAX_FILES` | Máximo de anexos por campanha; até 5. |
| `CAMPAIGN_ATTACHMENT_MAX_TOTAL_MB` | Tamanho total máximo dos anexos; até 15 MB. |
| `SENDER_RECIPIENTS_24H_LIMIT` | Limite local por remetente em 24 horas. |
| `ORG_RECIPIENTS_10M_LIMIT`, `ORG_RECIPIENTS_24H_LIMIT` | Limites locais da organização. |
| `SENDER_BATCH_DELAY_MS` | Intervalo mínimo entre grupos do mesmo remetente; 11.000 ms no ambiente informado. |
| `WORKER_CONCURRENCY` | Número máximo de trabalhos simultâneos por worker; 2 no ambiente informado. |
| `MAX_ATTEMPTS`, `RETRY_DELAY_MS` | Número máximo e intervalo das tentativas. |
| `SMTP_TIMEOUT_MS` | Tempo limite de uma operação SMTP. |
| `RATE_LIMIT_MAX`, `RATE_LIMIT_WINDOW_SECONDS` | Limite de chamadas à API por janela de tempo. |

As demais opções e seus valores de exemplo estão em `.env.example`.

## Antes de usar em produção

- Use HTTPS e armazene senhas e chaves em um gerenciador de segredos.
- Configure um IP público fixo e autorize-o no Admin Console do Google.
- Faça backups dos volumes do PostgreSQL e do RabbitMQ e teste a restauração.
- Monitore as filas, especialmente `campaign.dead`.
- Defina um processo de retenção e controle de acesso para campanhas, destinatários e anexos armazenados no PostgreSQL.
- O formulário pede confirmação de autorização, mas o app **não** gerencia consentimentos, listas de supressão ou descadastro. Esses processos precisam ser providenciados separadamente.
- O app verifica extensão e tamanho dos anexos, mas não faz verificação antivírus. Examine os arquivos antes de enviá-los.
- Não há personalização por destinatário, agendamento de campanhas, métricas de abertura/clique nem confirmação de entrega do Google.
- O Compose é um ponto de partida; sozinho, não oferece alta disponibilidade.

## Organização do código

O projeto separa as regras da campanha dos detalhes de HTTP, banco de dados, RabbitMQ e SMTP. A direção esperada das dependências é:

```text
main → interfaces → application → domain
  └──────────────→ infrastructure
```

`main` monta as dependências concretas. As interfaces traduzem pedidos HTTP e mensagens RabbitMQ. Os casos de uso coordenam o trabalho. O domínio contém regras que não precisam conhecer serviços externos.

Como o projeto usa JavaScript, as portas são contratos definidos pelos objetos e funções recebidos pelos casos de uso; não são interfaces verificadas pelo compilador.

### `src/domain/` — regras centrais

- `campaign.js`: divide destinatários em grupos sem alterar a ordem.
- `delivery.js`: junta a assinatura ao HTML e classifica resultados e erros SMTP.

Esses módulos não acessam banco, rede, Express, RabbitMQ ou Google.

### `src/application/` — casos de uso

- `campaign-service.js`: reúne operações de campanhas e combina dados de cotas para o painel.
- `worker-service.js`: coordena o processamento de um lote usando dependências recebidas por parâmetro.

Os serviços recebem repositórios e funções de envio/fila por injeção de dependência. Assim, podem ser testados sem iniciar os serviços externos.

### `src/interfaces/` — entradas e saídas da aplicação

- `http/app.js`: rotas HTTP, autenticação das requisições e entrega dos arquivos do painel.
- `http/attachments.js`: recebe uploads e valida extensão e tamanho dos anexos.
- `http/validation.js`: valida os campos recebidos na criação da campanha.
- `worker/consumer.js`: converte mensagens RabbitMQ para o formato usado pelo caso de uso do worker e registra os consumidores.

### `src/infrastructure/` — serviços externos

- `config.js`: carrega e valida as configurações do ambiente.
- `database/postgres.js`: cria o banco e executa operações de cotas, intervalos e limites de chamadas.
- `database/campaign-repository.js`: grava e consulta campanhas, destinatários, anexos e outbox.
- `database/worker-repository.js`: grava estados e resultados dos lotes em operações transacionais.
- `database/repositories.js`: adapta as operações PostgreSQL aos contratos usados pela aplicação.
- `messaging/rabbitmq.js`: declara filas e publica ou consome mensagens com confirmação.
- `email/google-smtp.js`: conecta ao relay Google com TLS e envia mensagens BCC.
- `google/auth.js`: verifica tokens e permissões do operador no Workspace.
- `google/gmail-signatures.js`: consulta assinaturas Gmail quando a integração está ativada.
- `http/rate-limit.js`: aplica limite de chamadas com dados guardados no PostgreSQL.

### `src/main/` — composição e inicialização

- `api.js`: cria as conexões e repositórios, injeta-os nos casos de uso e inicia o servidor HTTP e a publicação da outbox.
- `worker.js`: cria as conexões e adaptadores, injeta-os no processador de lotes e inicia os consumidores RabbitMQ.

Esses arquivos são os pontos de entrada usados pelo Docker e pelos comandos npm.

### Painel, configuração e testes

- `public/index.html`, `public/app.js` e `public/styles.css`: estrutura, comportamento e aparência do painel.
- `.env.example`: exemplo das configurações; copie para `.env` e preencha os valores.
- `package.json` e `package-lock.json`: comandos e dependências do projeto.
- `Dockerfile` e `docker-compose.yml`: imagem e serviços do ambiente local.
- `.dockerignore` e `.gitignore`: arquivos excluídos do build e do controle de versão.
- `test/`: testes de login, validação, campanhas, anexos, filas, cotas, assinatura Gmail e envio BCC.

Execute toda a suíte com `npm test`.
