export const messages = {
  'pt-BR': {
    translation: {
      app: { name: 'Argos Mail' },
      common: { loading: 'Carregando…', unexpectedError: 'Algo deu errado. Tente de novo em instantes.' },
      activate: {
        title: 'Ative sua conta',
        intro: 'Defina a senha que você vai usar para entrar no console.',
        password: 'Nova senha',
        passwordHint: 'No mínimo 12 caracteres.',
        confirm: 'Repita a senha',
        mismatch: 'As senhas não conferem.',
        submit: 'Ativar e entrar',
        missingToken: 'Este link de ativação está incompleto. Abra de novo o link do email de boas-vindas.',
      },
      login: {
        title: 'Entrar no console',
        email: 'Email',
        password: 'Senha',
        submit: 'Entrar',
      },
      locked: {
        title: 'Conta suspensa',
        intro:
          'A fatura abaixo está em aberto. Os envios (campanhas, automações e transacionais) estão pausados e nada foi perdido: tudo volta assim que o pagamento for confirmado.',
        amount: 'Valor em aberto',
        dueDate: 'Venceu em {{date}}',
        pix: 'PIX copia e cola',
        copy: 'Copiar código PIX',
        copied: 'Código copiado',
        qrAlt: 'QR Code do PIX',
        payInvoice: 'Abrir a fatura (PIX, boleto ou cartão)',
        boleto: 'Baixar o boleto',
        noInvoice: 'Fale com o suporte do Argos Mail para regularizar a conta.',
        export: 'Exportar meus dados',
        exportHint: 'Você pode baixar os dados da conta a qualquer momento (LGPD).',
        afterPayment: 'Já pagou? A reativação é automática em poucos minutos. Recarregue esta página.',
        reload: 'Recarregar',
      },
      home: {
        greeting: 'Olá, {{name}}!',
        intro: 'Sua conta está ativa. Contatos, campanhas e automações chegam nas próximas versões do console.',
        signedInAs: 'Conectado como {{email}}',
        logout: 'Sair',
      },
    },
  },
} as const;
