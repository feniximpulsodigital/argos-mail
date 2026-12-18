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
      home: {
        greeting: 'Olá, {{name}}!',
        intro: 'Sua conta está ativa. Contatos, campanhas e automações chegam nas próximas versões do console.',
        signedInAs: 'Conectado como {{email}}',
        logout: 'Sair',
      },
    },
  },
} as const;
