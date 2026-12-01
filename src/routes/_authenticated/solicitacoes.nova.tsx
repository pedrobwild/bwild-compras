import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useRef, useState } from "react";
import { useFieldArray, useForm, Controller, type Resolver } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { toast } from "sonner";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, Trash2, Info, FileSearch, ChevronDown, ChevronRight, ExternalLink } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { FileDropzone, type PendingFile } from "@/components/FileDropzone";
import { uploadAnexo } from "@/lib/upload";
import { AMBIENTES, CATEGORIAS, LOCAIS_ENTREGA, UNIDADES, fmtDate, maskBRL, parseBRL } from "@/lib/format";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { useLeituraProjeto, limparRascunho, type ValidacaoAplicada } from "@/components/ValidacaoProjeto";
import { useRecursosBanco } from "@/hooks/useRecursos";
import { ClientePicker } from "@/components/ClientePicker";
import { calcularComprarAte, hojeSP, lerPrazoDias, prazoVencido } from "@/lib/prazos";
import { mesclarClientes, normalizar, rotuloCliente, sugerirCliente, type ClienteDeSolicitacao, type ClienteObraOpcao } from "@/lib/clientes";

export const Route = createFileRoute("/_authenticated/solicitacoes/nova")({
  head: () => ({
    meta: [
      { title: "Nova solicitação — Bwild Compras" },
      { name: "description", content: "Peça materiais e serviços para a obra." },
      { property: "og:title", content: "Nova solicitação — Bwild Compras" },
      { property: "og:description", content: "Peça materiais e serviços para a obra." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: NovaSolicitacao,
});

const itemSchema = z.object({
  descricao: z.string().trim().min(1, "Descreva o item").max(500),
  quantidade: z.preprocess(
    (v) => (v === "" || v == null || (typeof v === "number" && Number.isNaN(v)) ? undefined : typeof v === "string" ? Number(v.replace(",", ".")) : v),
    z.number({ message: "Informe a qtd" }).positive("Qtd > 0").max(1e9),
  ),
  unidade: z.string().max(20),
  ambiente: z.string().max(60).optional(),
  referencia_projeto: z.string().max(200).optional(),
  observacao: z.string().max(500).optional(),
  categoria: z.string().max(60).optional(),
  especificacao: z.string().max(2000).optional(),
  link_referencia: z.string().max(1000).optional(),
  origem: z.enum(["manual", "projeto_executivo"]).optional(),
});

const schema = z.object({
  cliente: z.string().trim().min(1, "Informe o cliente").max(150),
  empreendimento: z.string().trim().max(150).optional(),
  unidade: z.string().trim().max(60).optional(),
  endereco_obra: z.string().trim().max(300).optional(),
  titulo: z.string().trim().min(1, "Informe um título").max(200),
  descricao: z.string().trim().max(2000).optional(),
  prioridade: z.enum(["baixa", "normal", "urgente"]),
  prazo_compra: z.string().optional(),
  prazo_fornecedor: z.string().optional(),
  data_necessaria: z.string().min(1, "Informe o prazo para o item chegar"),
  fornecedor_previsto: z.string().trim().max(150).optional(),
  valor_estimado: z.string().optional(),
  local_entrega_previsto: z.string().max(60).optional(),
  itens: z.array(itemSchema).min(1, "Adicione pelo menos 1 item"),
});
type FormValues = z.infer<typeof schema>;
// "Prazo para efetivar a compra" só aparece e só é exigido quando o banco tem a coluna prazo_compra
// (antes era obrigatório na tela e o valor era descartado ao salvar).
const resolverSemPrazoCompra = zodResolver(schema) as unknown as Resolver<FormValues>;
const resolverComPrazoCompra = zodResolver(
  schema.extend({ prazo_compra: z.string().min(1, "Informe o prazo para efetivar a compra") }),
) as unknown as Resolver<FormValues>;
// Com prazo_fornecedor_dias no banco, digita-se o prazo do fornecedor e o banco calcula o "Comprar até".
const resolverComPrazoFornecedor = zodResolver(
  schema.extend({
    prazo_fornecedor: z.string().trim().min(1, "Informe o prazo do fornecedor").refine((v) => lerPrazoDias(v) != null, "Use um número inteiro de 0 a 365"),
  }),
) as unknown as Resolver<FormValues>;
const SEM_LOCAL = "nao_informado";

const emptyItem = { descricao: "", quantidade: 1, unidade: "un", ambiente: "", referencia_projeto: "", observacao: "", categoria: "", especificacao: "", link_referencia: "", origem: "manual" as const };

function Section({ title, children, hint }: { title: string; hint?: string; children: React.ReactNode }) {
  return (
    <section className="rounded-lg border bg-card p-4 md:p-6">
      <h2 className="font-semibold">{title}</h2>
      {hint && <p className="mt-1 text-sm text-muted-foreground">{hint}</p>}
      <div className="mt-4 space-y-4">{children}</div>
    </section>
  );
}
const Err = ({ m }: { m?: string }) => (m ? <p className="text-xs text-destructive">{m}</p> : null);

function NovaSolicitacao() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [files, setFiles] = useState<PendingFile[]>([]);
  const [saving, setSaving] = useState(false);

  const { data: sugestoes } = useQuery({
    queryKey: ["sugestoes-obra"],
    queryFn: async () => {
      const { data } = await supabase.from("solicitacoes").select("cliente, empreendimento, endereco_obra").order("created_at", { ascending: false }).limit(1000);
      const rows = (data ?? []) as { cliente: string; empreendimento: string | null; endereco_obra: string | null }[];
      return {
        clientes: [...new Set(rows.map((r) => r.cliente).filter(Boolean))],
        empreendimentos: [...new Set(rows.map((r) => r.empreendimento).filter(Boolean))] as string[],
        enderecos: rows,
      };
    },
  });

  const recursos = useRecursosBanco();
  // Chave própria (prefixo ["clientes"] para a tela de Clientes invalidar) e sempre recarregada:
  // antes um erro passageiro deixava a lista vazia em cache e o cliente recém-cadastrado não aparecia.
  const { data: clientesObras = [], refetch: recarregarClientes } = useQuery({
    queryKey: ["clientes", "opcoes"],
    refetchOnMount: "always",
    retry: (n, e: any) => e?.code !== "42P01" && n < 2,
    queryFn: async () => {
      // Paginado (o banco devolve no máximo 1000 linhas por vez) e somado aos clientes que só
      // existem em solicitações — antes esses sumiam da lista.
      const PAG = 1000;
      const cadastro: ClienteObraOpcao[] = [];
      for (let de = 0; ; de += PAG) {
        const { data, error } = await supabase.from("clientes_obras").select("id, nome, empreendimento, unidade, endereco")
          .order("nome").order("id").range(de, de + PAG - 1);
        if (error) { if ((error as any).code === "42P01") return [] as ClienteObraOpcao[]; throw error; }
        cadastro.push(...((data ?? []) as ClienteObraOpcao[]));
        if (!data || data.length < PAG) break;
      }
      const sols: ClienteDeSolicitacao[] = [];
      for (let de = 0; ; de += PAG) {
        const { data, error } = await supabase.from("solicitacoes").select("cliente, empreendimento, unidade, endereco_obra")
          .order("created_at", { ascending: false }).order("id").range(de, de + PAG - 1);
        if (error) break; // sem acesso às solicitações: mostra só o cadastro
        sols.push(...((data ?? []) as ClienteDeSolicitacao[]));
        if (!data || data.length < PAG) break;
      }
      return mesclarClientes(cadastro, sols);
    },
  });
  const [clienteObraId, setClienteObraId] = useState<string | null>(null);
  const escolherCliente = (c: ClienteObraOpcao) => {
    setClienteObraId(c.id);
    form.setValue("cliente", c.nome, { shouldValidate: true });
    form.setValue("empreendimento", c.empreendimento ?? "");
    form.setValue("unidade", c.unidade ?? "");
    form.setValue("endereco_obra", c.endereco ?? "");
  };
  const exigePrazo = useRef(recursos);
  exigePrazo.current = recursos;
  const form = useForm<FormValues>({
    resolver: (valores, ctx, opcoes) =>
      (exigePrazo.current.prazoFornecedor ? resolverComPrazoFornecedor : exigePrazo.current.prazoCompra ? resolverComPrazoCompra : resolverSemPrazoCompra)(valores, ctx, opcoes),
    defaultValues: { prioridade: "normal", itens: [emptyItem] },
  });
  const { fields, append, remove, replace } = useFieldArray({ control: form.control, name: "itens" });
  const e = form.formState.errors;
  const [autoLer, setAutoLer] = useState(true);
  const [extra, setExtra] = useState<{ extracao_id: string | null; area_m2: number | null; prazo_obra: string | null }>({ extracao_id: null, area_m2: null, prazo_obra: null });

  const aplicarValidacao = (v: ValidacaoAplicada) => {
    const cur = form.getValues();
    const obra = { cliente: v.obra.cliente.trim(), empreendimento: v.obra.empreendimento.trim(), unidade: v.obra.unidade.trim(), endereco_obra: v.obra.endereco.trim() } as const;
    const chaves = Object.keys(obra) as (keyof typeof obra)[];
    const conflito = chaves.some((k) => obra[k] && cur[k]?.trim() && cur[k]!.trim() !== obra[k]);
    const substituir = !conflito || window.confirm("Substituir dados da obra pelos do projeto?");
    const sugerido = sugerirCliente(clientesObras, { cliente: obra.cliente, empreendimento: obra.empreendimento, unidade: obra.unidade });
    if (sugerido && (!clienteObraId || substituir)) {
      escolherCliente(sugerido);
      toast.info(`Cliente sugerido pelo projeto: ${rotuloCliente(sugerido)}`);
    } else {
      for (const k of chaves) if (obra[k] && (substituir || !cur[k]?.trim())) form.setValue(k, obra[k]);
      if (substituir && obra.cliente) setClienteObraId(null);
    }
    if (!cur.titulo?.trim()) {
      const emp = form.getValues("empreendimento") || "";
      const un = form.getValues("unidade") || "";
      form.setValue("titulo", `Compras projeto executivo — ${[emp, un].filter(Boolean).join(" ")}`.trim().replace(/ —$/, ""));
    }
    if (v.avisos.length) {
      const bloco = "Avisos do projeto:\n" + v.avisos.map((a) => `- ${a}`).join("\n");
      form.setValue("descricao", [cur.descricao?.trim(), bloco].filter(Boolean).join("\n\n").slice(0, 2000));
    }
    const novos = v.itens.map((i) => ({
      descricao: i.descricao, quantidade: (i.quantidade == null ? "" : String(i.quantidade).replace(".", ",")) as unknown as number, unidade: i.unidade || "un", ambiente: i.ambiente,
      referencia_projeto: i.referencia_projeto, observacao: i.observacao, categoria: i.categoria, especificacao: i.especificacao,
      link_referencia: i.link_referencia, origem: "projeto_executivo" as const,
    }));
    const atuais = cur.itens ?? [];
    const soVazio = atuais.length === 1 && !atuais[0].descricao?.trim();
    if (soVazio || atuais.length === 0) replace(novos);
    else append(novos);
    setExtra({ extracao_id: v.extracao_id, area_m2: v.area_m2, prazo_obra: v.prazo_obra });
    toast.success(`${novos.length} itens aplicados à solicitação`);
  };
  const leitura = useLeituraProjeto((v) => aplicarValidacao(v));
  const isPdf = (f: File) => f.type === "application/pdf" || /\.pdf$/i.test(f.name);
  const onFilesChange = (next: PendingFile[]) => {
    const novosPdf = next.filter((pf) => !files.includes(pf) && isPdf(pf.file));
    setFiles(next);
    if (autoLer && novosPdf.length && !leitura.ocupado) leitura.ler(novosPdf[0].file, novosPdf[0].file.name);
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const onInvalid = (errs: any) => {
    const itensErr = (errs.itens ?? []) as ({ quantidade?: unknown; descricao?: unknown } | undefined)[];
    const semQtd = Array.isArray(itensErr) ? itensErr.filter((x) => x?.quantidade).length : 0;
    toast.error(semQtd ? `Há ${semQtd} ${semQtd === 1 ? "item" : "itens"} sem quantidade` : "Revise os campos destacados");
    const ordem = ["cliente", "titulo"] as const;
    for (const k of ordem) if (errs[k]) return form.setFocus(k);
    if (Array.isArray(itensErr)) {
      const idx = itensErr.findIndex((x) => x);
      if (idx >= 0) {
        const campo = itensErr[idx]?.descricao ? "descricao" : "quantidade";
        const el = document.querySelector<HTMLElement>(`[name="itens.${idx}.${campo}"]`);
        el?.scrollIntoView({ behavior: "smooth", block: "center" });
        el?.focus({ preventScroll: true });
      }
    }
  };

  const onSubmit = async (v: FormValues) => {
    setSaving(true);
    try {
      let vinculo = clienteObraId?.startsWith("sol:") ? null : clienteObraId;
      // Cliente novo entra no cadastro mesmo sem a coluna de vínculo (vincular_clientes.sql);
      // antes isso dependia da coluna e o cliente nunca era cadastrado.
      if (!vinculo) {
        const igual = clientesObras.find((c) => !c.semCadastro && normalizar(c.nome) === normalizar(v.cliente)
          && normalizar(c.empreendimento) === normalizar(v.empreendimento) && normalizar(c.unidade) === normalizar(v.unidade));
        if (igual) vinculo = igual.id;
        else {
          const { data: novo, error: ne } = await supabase.from("clientes_obras").insert({
            nome: v.cliente.trim(), empreendimento: v.empreendimento?.trim() || null,
            unidade: v.unidade?.trim() || null, endereco: v.endereco_obra?.trim() || null,
          } as never).select("id").single();
          const semTabela = ne && (ne.code === "42P01" || ne.code === "PGRST205");
          if (ne && !semTabela) toast.warning("A solicitação será enviada, mas o cliente não entrou no cadastro: " + ne.message);
          else if (novo) { vinculo = (novo as { id: string }).id; qc.invalidateQueries({ queryKey: ["clientes"] }); }
        }
      }
      const payload: Record<string, unknown> = {
        cliente: v.cliente,
        empreendimento: v.empreendimento || null,
        unidade: v.unidade || null,
        endereco_obra: v.endereco_obra || null,
        titulo: v.titulo,
        descricao: v.descricao || null,
        prioridade: v.prioridade,
        data_necessaria: v.data_necessaria || null,
        // Com o prazo do fornecedor, o banco calcula prazo_compra; sem ele, segue o campo antigo.
        ...(recursos.prazoFornecedor
          ? { prazo_fornecedor_dias: lerPrazoDias(v.prazo_fornecedor) }
          : recursos.prazoCompra ? { prazo_compra: v.prazo_compra || null } : {}),
        ...(recursos.previstos
          ? {
              fornecedor_previsto: v.fornecedor_previsto?.trim() || null,
              valor_estimado: v.valor_estimado ? parseBRL(v.valor_estimado) : null,
              local_entrega_previsto: v.local_entrega_previsto && v.local_entrega_previsto !== SEM_LOCAL ? v.local_entrega_previsto : null,
            }
          : {}),
        area_m2: extra.area_m2,
        prazo_obra: extra.prazo_obra,
        extracao_id: extra.extracao_id,
        ...(recursos.clienteObra && vinculo ? { cliente_obra_id: vinculo } : {}),
      };
      // Se o banco ainda não tiver alguma coluna nova, remove e tenta de novo.
      let res = await supabase.from("solicitacoes").insert(payload as never).select("id, codigo").single();
      for (let t = 0; t < 5 && res.error; t++) {
        const m = /'([a-z_0-9]+)' column/i.exec(res.error.message ?? "");
        if (!m || !(m[1] in payload)) break;
        delete payload[m[1]];
        res = await supabase.from("solicitacoes").insert(payload as never).select("id, codigo").single();
      }
      const { data: sol, error } = res;
      if (error) throw error;
      const id = sol.id as string;

      const { error: ie } = await supabase.from("solicitacao_itens").insert(
        v.itens.map((i) => ({
          solicitacao_id: id,
          descricao: i.descricao,
          quantidade: i.quantidade,
          unidade: i.unidade || "un",
          ambiente: i.ambiente || null,
          referencia_projeto: i.referencia_projeto || null,
          observacao: i.observacao || null,
          categoria: i.categoria || null,
          especificacao: i.especificacao?.trim() || null,
          link_referencia: i.link_referencia?.trim() || null,
          origem: i.origem ?? "manual",
        })),
      );
      if (ie) throw ie;

      if (extra.extracao_id) {
        const { error: xe } = await supabase.from("extracoes_projeto").update({ solicitacao_id: id }).eq("id", extra.extracao_id);
        if (xe) console.warn("Não foi possível vincular a leitura do projeto:", xe.message);
      }
      files.forEach((f) => limparRascunho(f.file.name));

      for (let idx = 0; idx < files.length; idx++) {
        try {
          await uploadAnexo(id, files[idx].file, (p) =>
            setFiles((prev) => prev.map((f, j) => (j === idx ? { ...f, progress: p } : f))),
          );
        } catch (err) {
          toast.error((err as Error).message);
        }
      }

      qc.invalidateQueries({ queryKey: ["painel"] });
      toast.success(`Solicitação ${sol.codigo} enviada para Compras`);
      navigate({ to: "/solicitacoes/$id", params: { id } });
    } catch (err) {
      toast.error("Não foi possível salvar: " + (err as Error).message);
      setSaving(false);
    }
  };

  return (
    <form onSubmit={form.handleSubmit(onSubmit, onInvalid)} className="mx-auto max-w-4xl space-y-5">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Nova solicitação</h1>
        <p className="text-sm text-muted-foreground">Descreva o que a obra precisa. Compras recebe na hora.</p>
      </div>

      <datalist id="dl-clientes">{sugestoes?.clientes.map((c) => <option key={c} value={c} />)}</datalist>
      <datalist id="dl-emp">{sugestoes?.empreendimentos.map((c) => <option key={c} value={c} />)}</datalist>

      <Section title="Obra">
        <div className="grid gap-4 md:grid-cols-2">
          <div className="space-y-1.5">
            <Label>Cliente *</Label>
            {/* Sempre a lista do cadastro: antes, sem a coluna cliente_obra_id no banco, a tela caía
                num campo de texto que só sugeria nomes de solicitações antigas — o cadastro sumia. */}
            <ClientePicker lista={clientesObras} valorId={clienteObraId} textoLivre={clienteObraId ? "" : form.watch("cliente") ?? ""}
              invalido={!!e.cliente} onEscolher={escolherCliente} onAbrir={() => recarregarClientes()}
              onNovo={(nome) => { setClienteObraId(null); form.setValue("cliente", nome, { shouldValidate: true }); }} />
            {(!clienteObraId || clienteObraId.startsWith("sol:")) && form.watch("cliente") && <p className="text-xs text-muted-foreground">Será cadastrado como cliente novo ao enviar.</p>}
            <Err m={e.cliente?.message} />
          </div>
          <div className="space-y-1.5">
            <Label>Empreendimento</Label>
            <Input list="dl-emp" {...form.register("empreendimento")} />
          </div>
          <div className="space-y-1.5">
            <Label>Unidade</Label>
            <Input placeholder="Ex.: Apto 1204" {...form.register("unidade")} />
          </div>
          <div className="space-y-1.5">
            <Label>Endereço da obra</Label>
            <Input {...form.register("endereco_obra")} />
          </div>
        </div>
      </Section>

      <Section title="Pedido">
        <div className="space-y-1.5">
          <Label>Título *</Label>
          <Input placeholder="Ex.: Ferragens marcenaria cozinha" {...form.register("titulo")} />
          <Err m={e.titulo?.message} />
        </div>
        <div className="space-y-1.5">
          <Label>Descrição</Label>
          <Textarea rows={3} {...form.register("descricao")} />
        </div>
        <div className="grid gap-4 md:grid-cols-2">
          <div className="space-y-1.5">
            <Label>Prioridade</Label>
            <Controller control={form.control} name="prioridade" render={({ field }) => (
              <Select value={field.value} onValueChange={field.onChange}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="baixa">Baixa</SelectItem>
                  <SelectItem value="normal">Normal</SelectItem>
                  <SelectItem value="urgente">Urgente</SelectItem>
                </SelectContent>
              </Select>
            )} />
          </div>
          {recursos.prazoFornecedor ? (
            <PrazoFornecedorCampo form={form} />
          ) : recursos.prazoCompra && (
            <div className="space-y-1.5">
              <Label>Prazo para efetivar a compra *</Label>
              <Input type="date" {...form.register("prazo_compra")} />
              {form.formState.errors.prazo_compra && <p className="text-xs text-destructive">{form.formState.errors.prazo_compra.message}</p>}
            </div>
          )}
          <div className="space-y-1.5">
            <Label>Prazo para o item chegar na obra *</Label>
            <Input type="date" {...form.register("data_necessaria")} />
            {form.formState.errors.data_necessaria && <p className="text-xs text-destructive">{form.formState.errors.data_necessaria.message}</p>}
          </div>
        </div>
        {recursos.prazoFornecedor && <ComprarAte form={form} />}
        {recursos.previstos && (
          <div className="grid gap-4 md:grid-cols-3">
            <div className="space-y-1.5">
              <Label htmlFor="fornecedor-previsto">Fornecedor previsto</Label>
              <Input id="fornecedor-previsto" maxLength={150} placeholder="Opcional" {...form.register("fornecedor_previsto")} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="valor-estimado">Valor estimado (R$)</Label>
              <Controller control={form.control} name="valor_estimado" render={({ field }) => (
                <Input id="valor-estimado" inputMode="numeric" placeholder="Opcional" value={field.value ?? ""} onChange={(ev) => field.onChange(maskBRL(ev.target.value))} />
              )} />
            </div>
            <div className="space-y-1.5">
              <Label>Local de entrega</Label>
              <Controller control={form.control} name="local_entrega_previsto" render={({ field }) => (
                <Select value={field.value || SEM_LOCAL} onValueChange={field.onChange}>
                  <SelectTrigger aria-label="Local de entrega"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value={SEM_LOCAL}>Não informado</SelectItem>
                    {LOCAIS_ENTREGA.map((l) => <SelectItem key={l} value={l}>{l}</SelectItem>)}
                  </SelectContent>
                </Select>
              )} />
            </div>
          </div>
        )}
      </Section>

      <Section title="Itens">
        <ItensFields form={form} fields={fields} remove={remove} />
        <Err m={e.itens?.message || e.itens?.root?.message} />
        <Button type="button" variant="outline" onClick={() => append(emptyItem)}><Plus className="h-4 w-4" /> Adicionar item</Button>
      </Section>

      <Section title="Projeto executivo">
        <div className="flex gap-2 rounded-md bg-accent/10 p-3 text-sm">
          <Info className="mt-0.5 h-4 w-4 shrink-0 text-accent" />
          <span>Recomendamos anexar o projeto executivo do cliente (folhas de marcenaria, elétrica, etc.) para Compras cotar certo.</span>
        </div>
        <label className="flex min-h-11 items-center justify-between gap-3 rounded-md border p-3 text-sm">
          <span><span className="font-medium">Identificar itens automaticamente</span><span className="block text-xs text-muted-foreground">Ao anexar um PDF, a IA lê o projeto e sugere os itens para você validar.</span></span>
          <Switch checked={autoLer} onCheckedChange={setAutoLer} />
        </label>
        <FileDropzone files={files} onChange={onFilesChange} disabled={saving}
          renderActions={(pf) => isPdf(pf.file) ? (
            <Button type="button" size="sm" variant="outline" disabled={leitura.ocupado || saving} onClick={() => leitura.ler(pf.file, pf.file.name)}>
              <FileSearch className="h-4 w-4" /> Ler projeto e identificar itens
            </Button>
          ) : null} />
        {leitura.element}
      </Section>

      <div className="sticky bottom-16 z-10 flex justify-end gap-2 rounded-lg border bg-card/95 p-3 backdrop-blur lg:bottom-4 lg:pr-40">
        <Button type="button" variant="ghost" onClick={() => navigate({ to: "/painel" })}>Cancelar</Button>
        <Button type="submit" disabled={saving}>{saving ? "Enviando…" : "Enviar para Compras"}</Button>
      </div>
    </form>
  );
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function ItensFields({ form, fields, remove }: { form: any; fields: { id: string }[]; remove: (i: number) => void }) {
  const errs = form.formState.errors.itens ?? [];
  const valores = (form.watch("itens") ?? []) as { categoria?: string }[];
  const agrupar = fields.length > 10;
  const grupos: [string, number[]][] = [];
  if (agrupar) {
    const m = new Map<string, number[]>();
    fields.forEach((_, i) => { const c = valores[i]?.categoria || "Sem categoria"; m.set(c, [...(m.get(c) ?? []), i]); });
    grupos.push(...[...m.entries()].sort((a, b) => (CATEGORIAS.indexOf(a[0]) + 100) % 120 - (CATEGORIAS.indexOf(b[0]) + 100) % 120));
  } else grupos.push(["", fields.map((_, i) => i)]);
  return (
    <div className="space-y-4">
      {grupos.map(([cat, idxs]) => (
        <div key={cat || "todos"} className="space-y-3">
          {agrupar && <h3 className="text-sm font-semibold">{cat} <span className="font-normal text-muted-foreground">({idxs.length})</span></h3>}
          {idxs.map((i) => (
            <ItemCard key={fields[i].id} form={form} i={i} err={errs[i]} podeRemover={fields.length > 1} onRemove={() => remove(i)} />
          ))}
        </div>
      ))}
    </div>
  );
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function ItemCard({ form, i, err, podeRemover, onRemove }: { form: any; i: number; err: any; podeRemover: boolean; onRemove: () => void }) {
  const origem = form.watch(`itens.${i}.origem`);
  const link = (form.watch(`itens.${i}.link_referencia`) ?? "") as string;
  const temDetalhe = !!(form.getValues(`itens.${i}.especificacao`) || link);
  const [aberto, setAberto] = useState(temDetalhe);
  return (
    <div className="rounded-md border bg-background p-3">
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
          Item {i + 1}
          {origem === "projeto_executivo" && <span className="rounded border border-accent/40 bg-accent/10 px-1.5 py-0.5 text-[10px] text-accent">do projeto</span>}
        </span>
        {podeRemover && (
          <button type="button" aria-label={`Remover item ${i + 1}`} title="Remover item" onClick={onRemove} className="flex h-9 w-9 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-destructive">
            <Trash2 className="h-4 w-4" />
          </button>
        )}
      </div>
      <div className="grid gap-3 md:grid-cols-12">
        <div className="space-y-1 md:col-span-6">
          <Label className="text-xs">Descrição *</Label>
          <Input {...form.register(`itens.${i}.descricao`)} />
          <Err m={err?.descricao?.message} />
        </div>
        <div className="space-y-1 md:col-span-2">
          <Label className="text-xs">Qtd</Label>
          <Input inputMode="decimal" {...form.register(`itens.${i}.quantidade`)} />
          <Err m={err?.quantidade?.message} />
        </div>
        <div className="space-y-1 md:col-span-2">
          <Label className="text-xs">Unidade</Label>
          <Controller control={form.control} name={`itens.${i}.unidade`} render={({ field }) => (
            <Select value={field.value} onValueChange={field.onChange}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>{UNIDADES.map((u) => <SelectItem key={u} value={u}>{u}</SelectItem>)}</SelectContent>
            </Select>
          )} />
        </div>
        <div className="space-y-1 md:col-span-2">
          <Label className="text-xs">Ambiente</Label>
          <Controller control={form.control} name={`itens.${i}.ambiente`} render={({ field }) => (
            <Select value={field.value || undefined} onValueChange={field.onChange}>
              <SelectTrigger><SelectValue placeholder="—" /></SelectTrigger>
              <SelectContent>{AMBIENTES.map((u) => <SelectItem key={u} value={u}>{u}</SelectItem>)}</SelectContent>
            </Select>
          )} />
        </div>
        <div className="space-y-1 md:col-span-4">
          <Label className="text-xs">Categoria</Label>
          <Controller control={form.control} name={`itens.${i}.categoria`} render={({ field }) => (
            <Select value={field.value || undefined} onValueChange={field.onChange}>
              <SelectTrigger><SelectValue placeholder="—" /></SelectTrigger>
              <SelectContent>{CATEGORIAS.map((u) => <SelectItem key={u} value={u}>{u}</SelectItem>)}</SelectContent>
            </Select>
          )} />
        </div>
        <div className="space-y-1 md:col-span-4">
          <Label className="text-xs">Referência no projeto (folha)</Label>
          <Input placeholder="Folha 09 – Marcenaria cozinha" {...form.register(`itens.${i}.referencia_projeto`)} />
        </div>
        <div className="space-y-1 md:col-span-4">
          <Label className="text-xs">Observação</Label>
          <Input {...form.register(`itens.${i}.observacao`)} />
        </div>
      </div>
      <button type="button" onClick={() => setAberto(!aberto)} className="mt-2 flex min-h-9 items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground">
        {aberto ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />} Mais detalhes (especificação e link)
      </button>
      {aberto && (
        <div className="mt-2 grid gap-3 md:grid-cols-12">
          <div className="space-y-1 md:col-span-7">
            <Label className="text-xs">Especificação</Label>
            <Textarea rows={2} className="field-sizing-content" {...form.register(`itens.${i}.especificacao`)} />
          </div>
          <div className="space-y-1 md:col-span-5">
            <Label className="text-xs">Link de referência</Label>
            <div className="flex gap-1">
              <Input placeholder="https://" {...form.register(`itens.${i}.link_referencia`)} />
              {/^https?:\/\//i.test(link) && (
                <a href={link} target="_blank" rel="noopener noreferrer" aria-label="Abrir link" title="Abrir link em nova aba" className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md border hover:bg-muted"><ExternalLink className="h-4 w-4" /></a>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

type FormNova = ReturnType<typeof useForm<FormValues>>;

function PrazoFornecedorCampo({ form }: { form: FormNova }) {
  const erro = form.formState.errors.prazo_fornecedor?.message;
  return (
    <div className="space-y-1.5">
      <Label htmlFor="prazo-fornecedor">Prazo do fornecedor (dias) *</Label>
      <Input id="prazo-fornecedor" inputMode="numeric" placeholder="Ex.: 15" {...form.register("prazo_fornecedor")} />
      {erro ? <p className="text-xs text-destructive">{erro}</p> : <p className="text-xs text-muted-foreground">Dias corridos entre a compra e a entrega.</p>}
    </div>
  );
}

/** "Comprar até", só leitura: data na obra menos o prazo do fornecedor (o banco grava o mesmo cálculo). */
function ComprarAte({ form }: { form: FormNova }) {
  const [dataObra, prazo] = form.watch(["data_necessaria", "prazo_fornecedor"]);
  const comprarAte = calcularComprarAte(dataObra, lerPrazoDias(prazo ?? ""));
  const vencido = prazoVencido(comprarAte, hojeSP());
  return (
    <div className={cn("rounded-md border px-3 py-2 text-sm", vencido ? "border-destructive/40 bg-destructive/5" : "bg-muted/40")} aria-live="polite">
      <span className="text-muted-foreground">Comprar até: </span>
      <span className={cn("font-medium tabular-nums", vencido && "text-destructive")}>{comprarAte ? fmtDate(comprarAte) : "preencha o prazo do fornecedor e a data na obra"}</span>
      {vencido && <p className="mt-1 text-xs text-destructive">Essa data já passou — a compra precisa ser feita o quanto antes. Você ainda pode enviar.</p>}
    </div>
  );
}
