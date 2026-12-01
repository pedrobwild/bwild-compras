# Correção do Valor em “Solicitar pagamento”

## Diagnóstico confirmado

- `valorPagamento` não remove `R$` nem espaços internos e só remove pontos quando existe vírgula; por isso `1.299` vira `1,299` em vez de `1299`.
- O schema usa a mensagem padrão do Zod para `NaN`.
- O diálogo mostra apenas o primeiro erro no rodapé, sem indicar o pagamento, e o campo Valor não mostra erro próprio nem formata ao perder o foco.

## Alterações propostas

1. **Interpretar valores brasileiros**
   - Ignorar `R$` e espaços, incluindo espaços usados ao copiar valores.
   - Tratar ponto como separador de milhar e vírgula como decimal; nunca interpretar ponto como decimal nesse campo.
   - Manter vazio ou somente espaços como `null`, sem transformá-los em zero.
   - Rejeitar letras restantes, como `1299 reais`, e números malformados, sem tentar aproveitar apenas parte do texto.
   - Preservar a proibição existente de valores negativos.

   | Entrada | Valor enviado |
   | --- | --- |
   | `R$ 1.299,90` | `1299.9` |
   | `1.299,90` | `1299.9` |
   | `1299,90` | `1299.9` |
   | `1299` | `1299` |
   | `1.299` | `1299` |
   | vazio ou espaços | `null` |
   | `1299 reais` | inválido; não grava |

2. **Dar mensagens claras e impedir gravação inválida**
   - Configurar `z.number()` e a validação de número finito com a mensagem **“Valor inválido. Use o formato 1.299,90.”**, eliminando a mensagem em inglês para esse campo.
   - Validar antes de enviar boletos ou gravar pagamentos, mantendo o fluxo transacional atual.

3. **Identificar exatamente o campo a corrigir**
   - Mostrar o erro abaixo do Valor do pagamento correspondente e associá-lo ao campo para acessibilidade.
   - Manter os erros associados ao ID estável de cada pagamento, para não trocá-los ao remover outro pagamento.
   - No rodapé, indicar **“Pagamento N: Valor inválido. Use o formato 1.299,90.”**; se houver vários valores inválidos, identificar os pagamentos afetados.
   - Revalidar o erro de valor quando esse campo for corrigido, sem apagar o erro de outro pagamento.

4. **Formatar ao sair do campo**
   - Ao perder o foco, apresentar valores válidos como `1.299,90`, com duas casas decimais e sem o prefixo `R$`.
   - Manter vazio como vazio; se inválido, preservar o texto digitado e mostrar o erro, sem convertê-lo em zero.

5. **Testar a correção e preservar o restante**
   - Adicionar testes para cada entrada da tabela, espaços com `R$`, zero, letras, separadores inválidos e números não finitos; preservar o teste/regra de valor negativo.
   - Testar o envio do valor numérico correto, a formatação ao perder o foco e o bloqueio de gravação e de upload quando houver valor inválido.
   - Testar dois pagamentos para confirmar que o erro pertence ao pagamento correto e continua correto após remover outro pagamento.
   - Executar os testes de pagamentos existentes e conferir visualmente o diálogo em celular e desktop; distinguir conferência simulada de eventual conferência com sessão real.

## Escopo técnico

- Alterações concentradas em `src/lib/pagamentos.ts`, `src/components/PagamentoEditor.tsx`, `src/components/PagamentoDialog.tsx` e seus testes existentes.
- Conversão e formatação centralizadas no módulo de pagamentos; apresentação dos erros no editor e no diálogo.
- Sem alterar funções de servidor, banco, migrações, permissões, etapas, anexos, Pix, divisão de cards ou demais regras de pagamentos.
- A correção também valerá para “Editar pagamentos”, pois utiliza o mesmo diálogo e o mesmo campo.
- **Implementar somente após seu ok. Não publicar automaticamente.**