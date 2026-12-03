# Evidências e sincronização

O checklist é baixado de `/api/v1/inspecoes/{id}/snapshot` e persistido no SQLite. Fotos e respostas enviam `snapshotItemId`. A conclusão salva as respostas por PUT, valida as pendências em `/concluir` e só então registra os metadados no lote de sincronização, sem duplicar respostas.

Na atualização do app, os campos de snapshot são adicionados sem apagar as tabelas. IDs antigos no formato `inspecao-snap-id` são preservados; itens do formato `inspecao-item-id` só recebem vínculo se o identificador original e a pergunta coincidirem. Respostas e fotos sem correspondência são preservadas e o envio informa o erro; não são associadas por posição ou ao primeiro modelo publicado.

As novas capturas são convertidas em JPEG, com o maior lado limitado a 1600 pixels e qualidade 0,7. No Android/iOS o arquivo é copiado para o diretório de documentos do app. Na web, a imagem é preservada como data URI no SQLite. Não há arquivo substituto quando a conversão falha.

Cada upload tem até 60 segundos. HTTP 413 e timeout possuem mensagens próprias na fila. Cada foto só recebe `SYNCED` quando seu evento passa. A conclusão aguarda as fotos pendentes e não usa os antigos fallbacks que omitiam respostas.

Uma foto já existente no item não comprova que outra foto foi entregue: cada evento é enviado individualmente. Como a API gera nomes aleatórios e não oferece chave de idempotência para fotos, uma resposta perdida após o upload ainda pode produzir uma cópia na retentativa.

Depois de atualizar o app, sincronize para obter os snapshots e tente novamente os eventos com erro. Arquivos antigos já perdidos no cache precisam ser capturados novamente; fotos já enviadas sem vínculo não são alteradas automaticamente.

Validação:

```sh
npm ci
npm test
npm run typecheck
```

Os testes usam SQLite em memória e simulam rede/câmera. É necessário validar também em um aparelho: capturar foto, fechar/reabrir o app offline, sincronizar em rede móvel e confirmar a imagem no item correto na revisão web. A dependência `expo-image-manipulator` exige gerar um novo build quando o aplicativo usa um cliente nativo próprio.
