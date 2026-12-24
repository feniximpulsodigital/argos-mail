# Amazon SES (v2), SNS e IAM — notas de integração

Lido na documentação oficial em 2026-12-24 (fontes ao fim). O que a documentação **não** diz está marcado
como "não documentado" e precisa ser confirmado numa conta AWS de teste antes da produção.

## Recursos por cliente (criados pelo master no provisionamento)

| Recurso                          | Nome no Argos Mail                                             | API                                                                                                                                                                                    |
| -------------------------------- | -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Configuration set                | `argos-<slug>`                                                 | `CreateConfigurationSet`                                                                                                                                                               |
| Tenant do SES                    | `argos-<slug>` (até 64 caracteres: letras, números, `-` e `_`) | `CreateTenant`                                                                                                                                                                         |
| Associação config set → tenant   | —                                                              | `CreateTenantResourceAssociation` (`ResourceArn`, `TenantName`)                                                                                                                        |
| Tópico SNS de eventos            | `argos-<slug>-events`                                          | SNS `CreateTopic` + `Subscribe` (HTTPS para `https://<slug>.argosmail.com.br/sns/eventos`)                                                                                             |
| Destino de eventos do config set | `sns`                                                          | `CreateConfigurationSetEventDestination` (`SnsDestination.TopicArn`, `MatchingEventTypes`: `SEND`, `REJECT`, `BOUNCE`, `COMPLAINT`, `DELIVERY`, `DELIVERY_DELAY`, `RENDERING_FAILURE`) |
| Usuário IAM do silo              | `argos-silo-<slug>`                                            | IAM `CreateUser`, `PutUserPolicy`, `CreateAccessKey`                                                                                                                                   |

- Tenants são **por região** e o padrão é 10.000 por conta (cota ajustável).
- `DeleteTenant` remove as associações, não os recursos. Apagar identidade ou config set ainda associado
  **falha**: no desprovisionamento, desassociar → apagar identidades → config set → tenant → tópico → IAM.
- A política de reputação "Standard" é atribuída ao criar o tenant. Pausar o envio de um cliente:
  `UpdateReputationEntityCustomerManagedStatus` (botão "pausar envio" do master).

## Domínio do cliente (assistente de 3 passos)

O engine pede ao master (`POST /internal/domains`), que tem as credenciais da plataforma:

1. registro global de domínios (recusa domínio de outro cliente);
2. `CreateEmailIdentity` com `ConfigurationSetName` do cliente e **Easy DKIM** (sem `DkimSigningAttributes`,
   ou `NextSigningKeyLength: RSA_2048_BIT`) → `DkimAttributes.Tokens` e `SigningHostedZone`;
3. `PutEmailIdentityMailFromAttributes` com `MailFromDomain: envio.<domínio>` e
   `BehaviorOnMxFailure: USE_DEFAULT_VALUE`;
4. `CreateTenantResourceAssociation` da identidade ao tenant do cliente;
5. atualiza a política IAM do silo com o ARN da nova identidade.

Registros DNS mostrados ao cliente:

| Tipo                   | Nome                           | Valor                                                                                        |
| ---------------------- | ------------------------------ | -------------------------------------------------------------------------------------------- |
| CNAME (×3)             | `<token>._domainkey.<domínio>` | `<token>.<SigningHostedZone>` (use o valor devolvido; em `sa-east-1` é `dkim.amazonses.com`) |
| MX                     | `envio.<domínio>`              | `10 feedback-smtp.<região>.amazonses.com` (exatamente um MX)                                 |
| TXT                    | `envio.<domínio>`              | `"v=spf1 include:amazonses.com ~all"`                                                        |
| TXT (só se não houver) | `_dmarc.<domínio>`             | `v=DMARC1; p=none; rua=mailto:dmarc@<domínio>`                                               |

Estado (`GetEmailIdentity`): `VerifiedForSendingStatus` (bool), `DkimAttributes.Status` e
`VerificationStatus` (`PENDING | SUCCESS | FAILED | TEMPORARY_FAILURE | NOT_STARTED`),
`MailFromAttributes.MailFromDomainStatus` (`PENDING | SUCCESS | FAILED | TEMPORARY_FAILURE`). O SES procura
os registros por até 72 horas.

## Envio (`SendEmail`, v2)

- Sempre com `TenantName` e `ConfigurationSetName` do cliente; o envio "só funciona se todos os recursos
  referenciados estiverem associados ao tenant". O nome do erro nesse caso **não é documentado**.
- `Content.Simple` aceita `Subject`, `Body.Html`, `Body.Text`, `Headers` (Name/Value) e `Attachments`
  (`FileName`, `ContentType`, `ContentDisposition`, `ContentId`, `RawContent`…): anexos inline com
  `content_id` não exigem montar MIME à mão.
- `EmailTags` (Name/Value) voltam em `mail.tags` dos eventos: usamos `argos_message_id` e `argos_workspace`.
- Erros tratados: `MessageRejected`, `MailFromDomainNotVerifiedException`, `SendingPausedException`,
  `AccountSuspendedException` (não tentar de novo); `TooManyRequestsException`, `LimitExceededException` e
  5xx (tentar de novo com espera; contam para o circuit breaker).
- Região preferida: `sa-east-1` (API `email.sa-east-1.amazonaws.com`, MAIL FROM
  `feedback-smtp.sa-east-1.amazonses.com`). **Não documentado:** a lista de regiões com tenants. Conferir
  com `CreateTenant` em `sa-east-1` antes de abrir para clientes.

## Eventos (SNS → engine)

- Corpo JSON com `Content-Type: text/plain`; cabeçalho `x-amz-sns-message-type`
  (`SubscriptionConfirmation`, `Notification`, `UnsubscribeConfirmation`); deduplicar por `MessageId`
  (até 3 novas tentativas a cada 20 s; resposta em menos de 15 s).
- **Assinatura:** string com pares `chave\nvalor\n` em ordem alfabética:
  - Notification: `Message`, `MessageId`, `Subject` (só se existir), `Timestamp`, `TopicArn`, `Type`;
  - confirmações: `Message`, `MessageId`, `SubscribeURL`, `Timestamp`, `Token`, `TopicArn`, `Type`.
  - `SignatureVersion` 1 = SHA1withRSA, 2 = SHA256withRSA (recomendado). Certificado só por HTTPS, de host
    `sns.<região>.amazonaws.com`, guardado em cache; `TopicArn` diferente do esperado é recusado.
  - Confirmação de assinatura: GET no `SubscribeURL` (só depois de validar a assinatura e o host).
- Payload SES: `eventType` (`Bounce`, `Complaint`, `Delivery`, `Send`, `Reject`, `DeliveryDelay`,
  `Rendering Failure`…), `mail.messageId`, `mail.tags`, e o objeto do tipo:
  - `bounce.bounceType` `Permanent` → supressão (hard bounce); `Transient` → só registro;
  - `complaint.complainedRecipients` → supressão;
  - `reject.reason` (`Bad content`).

## Tópico SNS por cliente

- Só tópico **Standard** (o SES não publica em FIFO).
- O tópico precisa de política permitindo `sns:Publish` ao principal de serviço `ses.amazonaws.com`, com as
  condições `AWS:SourceAccount` = conta da plataforma e `AWS:SourceArn` =
  `arn:aws:ses:<região>:<conta>:configuration-set/<nome>` (o master grava a política com `SetTopicAttributes`
  logo depois do `CreateTopic`). Sem ela, o destino de eventos do configuration set não entrega nada.
- Assinatura HTTPS para `https://<slug>.argosmail.com.br/webhooks/ses-events`; o engine confirma pela
  `SubscribeURL` depois de validar a assinatura (ver acima) e aceita só os ARNs de `SNS_TOPIC_ARNS`.

## IAM do silo

Um usuário IAM por silo (`argos-<slug>`), política inline `argos-silo-sending`:

- `Allow` `ses:SendEmail` e `ses:SendRawEmail` com `Resource` = configuration set do cliente
  (`arn:aws:ses:<região>:<conta>:configuration-set/argos-<slug>`), as identidades dos domínios do cliente
  (`…:identity/<domínio>`) e `…:tenant/*`;
- sem domínio nenhum, a política vira um `Deny` (o silo não consegue enviar);
- a política é regravada a cada domínio criado ou removido, e as chaves de acesso são trocadas no
  reprovisionamento (a anterior é apagada).

**A confirmar numa conta de teste:** a chave de condição `ses:TenantName` não aparece na referência de
serviço que conseguimos ler; por isso o recurso `tenant` usa curinga. A garantia contra "domínio de outro
cliente" vem, nesta ordem: (1) do engine, que só envia com "De" em domínio verificado da própria conta;
(2) do SES, que recusa o envio quando a identidade ou o configuration set não estão associados ao tenant
informado; (3) desta política, que só lista as identidades do cliente.

## Fontes

- https://docs.aws.amazon.com/ses/latest/dg/tenants.html
- https://docs.aws.amazon.com/ses/latest/APIReference-V2/ (CreateTenant, CreateTenantResourceAssociation,
  DeleteTenant, GetTenant, ListTenantResources, SendEmail, CreateEmailIdentity, GetEmailIdentity,
  PutEmailIdentityMailFromAttributes, CreateConfigurationSetEventDestination)
- https://docs.aws.amazon.com/ses/latest/dg/mail-from.html
- https://docs.aws.amazon.com/ses/latest/dg/send-email-authentication-dkim-easy-managing.html
- https://docs.aws.amazon.com/ses/latest/dg/event-publishing-retrieving-sns-contents.html
- https://docs.aws.amazon.com/general/latest/gr/ses.html
- https://docs.aws.amazon.com/sns/latest/dg/sns-verify-signature-of-message.html e a página de verificação
  campo a campo; http-header.html; http-notification-json.html; SendMessageToHttp.prepare.html
- https://docs.aws.amazon.com/ses/latest/dg/control-user-access.html
- https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazonsimpleemailservicev2.html
