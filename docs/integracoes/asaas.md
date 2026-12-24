# Integração com o Asaas (Fase 3)

Conferido na documentação oficial (docs.asaas.com) em 2026-12-24. Cada item cita a página lida. Se o
Asaas mudar algo, atualize este arquivo **antes** do código.

## Conexão

- Base: sandbox `https://api-sandbox.asaas.com/v3`; produção `https://api.asaas.com/v3`
  ([authentication-2](https://docs.asaas.com/docs/authentication-2.md)).
- Chave no header `access_token`. Sandbox começa com `$aact_hmlg_`, produção com `$aact_prod_`. 401 = chave
  inválida.
- `User-Agent` obrigatório para contas criadas a partir de 13/06/2024. Enviamos `ArgosMail/<versão>`.
- Limites ([rate-e-quota-limit](https://docs.asaas.com/reference/rate-e-quota-limit.md)): 25.000 requisições por
  conta a cada 12 h; até 50 GET simultâneos; 429 sem `Retry-After` (cabeçalhos `RateLimit-*` informam a cota). Não
  repetir na hora: o cliente devolve `AsaasError` com `status: 429` e quem chamou tenta de novo mais tarde (fila).
- Listagens: `offset`, `limit` (máx. 100), resposta `{ object: "list", hasMore, totalCount, limit, offset, data }`.
- Valores monetários são números decimais em reais. No código, só centavos inteiros; a conversão fica em
  `asaas/client.ts`.

## Recursos usados

| Uso no Argos Mail                      | Endpoint                                                               | Observações                                                                                                                                                                   |
| -------------------------------------- | ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Achar cliente antes de criar           | `GET /customers?externalReference=` e `?cpfCnpj=`                      | a API aceita duplicados                                                                                                                                                       |
| Criar cliente                          | `POST /customers`                                                      | obrigatórios `name`, `cpfCnpj`; enviamos `notificationDisabled: true` (a régua é nossa)                                                                                       |
| Assinatura                             | `POST /subscriptions`                                                  | `billingType: UNDEFINED`, `cycle: MONTHLY \| YEARLY`, `externalReference` = id do tenant, `callback.successUrl` no checkout                                                   |
| Alterar assinatura                     | `PUT /subscriptions/{id}`                                              | `updatePendingPayments: true` leva valor/ciclo às cobranças pendentes já geradas                                                                                              |
| Consultar assinatura                   | `GET /subscriptions/{id}`                                              | `nextDueDate`, `status` (`ACTIVE`, `EXPIRED`, `INACTIVE`)                                                                                                                     |
| Cobranças da assinatura                | `GET /subscriptions/{id}/payments`                                     | reconciliação e ciclo atual                                                                                                                                                   |
| Cancelar assinatura                    | `DELETE /subscriptions/{id}`                                           | remove pendentes e vencidas; pagas ficam; emite `SUBSCRIPTION_DELETED`                                                                                                        |
| Cobrança avulsa                        | `POST /payments`                                                       | pró-rata de upgrade e excedente; `billingType: UNDEFINED`; não mandar `fine`/`interest`                                                                                       |
| Consultar / alterar / excluir cobrança | `GET`, `PUT`, `DELETE /payments/{id}`                                  | o `PUT` exige `billingType`, `value`, `dueDate`; usado para abater crédito de downgrade                                                                                       |
| Listar cobranças                       | `GET /payments?customer=&status=&dueDate[ge]=`                         | reconciliação                                                                                                                                                                 |
| PIX                                    | `GET /payments/{id}/pixQrCode`                                         | `encodedImage` (PNG base64), `payload` (copia e cola), `expirationDate`                                                                                                       |
| NFS-e automática da assinatura         | `POST` (criar) / `PUT` (alterar) `/subscriptions/{id}/invoiceSettings` | `effectiveDatePeriod: ON_PAYMENT_CONFIRMATION`; `taxes` é o estado completo (campo omitido vira nulo)                                                                         |
| NFS-e de avulsa                        | `POST /invoices` (agenda)                                              | `payment`, `serviceDescription`, `observations`, `value`, `deductions`, `effectiveDate`, `municipalServiceName` e `municipalServiceId` **ou** `municipalServiceCode`, `taxes` |
| Serviços municipais                    | `GET /fiscalInfo/services?description=`                                | nem toda prefeitura tem lista; no Portal Nacional usa-se `municipalServiceCode`                                                                                               |
| Webhook                                | `POST /webhooks`, `GET /webhooks`, `PUT /webhooks/{id}`                | até 10 por conta; `interrupted: false` no `PUT` reativa fila interrompida                                                                                                     |

## Webhooks

- Token no header `asaas-access-token` (32 a 255 caracteres, sem espaços, diferente da chave da API)
  ([receba-eventos](https://docs.asaas.com/docs/receba-eventos-do-asaas-no-seu-endpoint-de-webhook.md)).
- Corpo: `{ id: "evt_…", event, dateCreated, account, payment | subscription | invoice }`. Entrega "pelo menos
  uma vez": persistimos pelo `id` (chave primária) e respondemos **200** na hora; **só 200 conta como sucesso**
  (201 e 204 são falha).
- 15 falhas seguidas **interrompem a fila** daquele webhook; os eventos ficam guardados por 14 dias
  ([fila-pausada](https://docs.asaas.com/docs/fila-pausada.md)). O job diário confere `interrupted` em
  `GET /webhooks` e abre alerta crítico; o botão "Reativar fila" do painel faz `PUT /webhooks/{id}` com
  `interrupted: false` ([como-reativar](https://docs.asaas.com/docs/como-reativar-fila-interrompida.md)).
- Eventos tratados: `PAYMENT_CREATED`, `PAYMENT_UPDATED`, `PAYMENT_CONFIRMED`, `PAYMENT_RECEIVED`,
  `PAYMENT_OVERDUE`, `PAYMENT_DELETED`, `PAYMENT_RESTORED`, `PAYMENT_REFUNDED`, `PAYMENT_PARTIALLY_REFUNDED`,
  `PAYMENT_CHARGEBACK_REQUESTED`, `PAYMENT_CHARGEBACK_DISPUTE`, `SUBSCRIPTION_INACTIVATED`, `SUBSCRIPTION_DELETED`,
  `INVOICE_*`. O `payment` traz `externalReference`, `subscription` (só em cobrança de assinatura), `customer`,
  `value`, `dueDate`, `invoiceUrl`, `bankSlipUrl`, `status`, `paymentDate`, `clientPaymentDate`.
- Nota com erro (`INVOICE_ERROR`): a documentação não traz campo próprio para o motivo; o alerta mostra
  `invoice.statusDescription` quando vier e guarda o evento inteiro.

## Decisões tomadas a partir da documentação

1. **Crédito de downgrade:** o Asaas não tem saldo de crédito do cliente. O crédito fica no master
   (`billing_credits`) e é abatido do valor da **próxima cobrança pendente da assinatura** com `PUT /payments/{id}`;
   se o crédito for maior que a cobrança, o resto passa para a seguinte.
2. **Desconto por N meses:** o `discount` do Asaas é desconto por pagamento antecipado, não serve. A assinatura é
   criada com o valor já descontado; a cada pagamento confirmado contamos um ciclo e, ao fim do prazo, a assinatura
   volta ao preço cheio (`PUT` com `updatePendingPayments: true`).
3. **Notificações do Asaas desligadas** no cliente (`notificationDisabled: true`): os lembretes D-3/D0, de
   suspensão e semanal saem do master, com o aviso sobre o transacional.
4. **Valor mínimo de cobrança:** não documentado nas páginas lidas. Pró-rata abaixo de R$ 5,00 não vira cobrança
   avulsa: é somada à próxima fatura (configurável em "Configurações → Cobrança").
5. **NFS-e no sandbox:** nenhuma restrição documentada; a conta precisa estar habilitada para emitir notas. Sem
   configuração fiscal preenchida no master, nenhuma nota é pedida e um alerta fica aberto.

## Testes

- Unitário/integração usam `FakeAsaas` (`apps/master/src/asaas/fake.ts`), que implementa os endpoints acima com
  o mesmo formato e dispara webhooks com o token configurado.
- O E2E do checkout roda contra o mesmo fake (`apps/master/src/asaas/fake-server.ts`). Com
  `ASAAS_SANDBOX_API_KEY=$aact_hmlg_…` no ambiente, o teste `tools/e2e/tests/asaas-sandbox.spec.ts` roda contra o
  sandbox de verdade.
