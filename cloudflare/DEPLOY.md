# Implantação do multiplayer Battleworld

O backend usa Cloudflare Workers + Durable Objects e aceita WebSocket seguro em `/ws`.

## Segredos obrigatórios no GitHub

No repositório, abra **Settings → Secrets and variables → Actions → New repository secret** e cadastre:

- `CLOUDFLARE_API_TOKEN`: token da Cloudflare com permissão de edição de Workers para a conta.
- `CLOUDFLARE_ACCOUNT_ID`: ID da conta Cloudflare.

Não coloque esses valores em arquivos do repositório nem os envie no chat.

## Criar o token Cloudflare

1. Abra o painel Cloudflare e vá a **My Profile → API Tokens**.
2. Crie um token usando o modelo **Edit Cloudflare Workers** para a conta correta.
3. Copie o token uma única vez e salve-o como o segredo `CLOUDFLARE_API_TOKEN`.
4. Copie o Account ID em **Workers & Pages → Overview** e salve como `CLOUDFLARE_ACCOUNT_ID`.

Depois que os dois segredos existirem, execute o workflow **Deploy Battleworld multiplayer backend** em Actions (ou faça novo commit dentro de `cloudflare/`).

## Endpoint esperado

O cliente Android está configurado para:

`wss://battleworld-rpg-rooms.murilosantossantos325.workers.dev/ws`

E o health check:

`https://battleworld-rpg-rooms.murilosantossantos325.workers.dev/health`

Se o subdomínio workers.dev da conta for diferente, atualize `CLOUD_ROOM_ENDPOINT` em `index.html` e em `android/app/src/main/assets/index.html`, então gere um novo APK.

## APK

Envie o arquivo `Battleworld_RPG_Cloud_Multiplayer_Source.zip` para a raiz do repositório. O workflow **Build Battleworld APK** vai compilar e publicar o artefato `Battleworld-RPG-APK`.

A implantação e o multiplayer só estarão ativos depois de o workflow Cloudflare terminar com sucesso e o novo APK ser instalado.
