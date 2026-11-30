const path = require('path');
const backendNodeModules = path.join(__dirname, '..', '..', 'node_modules');
if (!module.paths.includes(backendNodeModules)) {
    module.paths.unshift(backendNodeModules);
}

const express = require('express');
const router = express.Router();
const { admin, db } = require('../config/firebase');
const { authMiddleware, verificarRole } = require('../middlewares/authMiddleware');

/**
 * Helper que monta a referência de produtos sempre isolada no tenant:
 * /tenants/${req.tenantId}/produtos
 */
function getProdutosCollection(tenantId) {
    return db.collection('tenants').doc(String(tenantId)).collection('produtos');
}

/**
 * Obtém as configurações de estoque (rotatividade + global legado) e de custos/margem do tenant
 */
async function obterConfigsTenant(tenantId) {
    const padrao = {
        configEstoque: {
            limiar_estoque_minimo: 0,
            limiar_global_legado: 0,
            limiar_alta_rotatividade: 0,
            limiar_baixa_rotatividade: 0
        },
        configCustosMargem: {
            margem_lucro_padrao_percent: 50,
            modo_calculo_margem: 'markup'
        }
    };
    try {
        const tenantSnap = await db.collection('tenants').doc(String(tenantId)).get();
        if (!tenantSnap.exists) return padrao;
        const data = tenantSnap.data() || {};

        const legadoRaw = parseFloat(data.limiar_estoque_minimo ?? data.config_estoque?.limiar_global_legado ?? 0);
        const limiarGlobal = Number.isNaN(legadoRaw) || legadoRaw < 0 ? 0 : Number(legadoRaw);
        const cfgEst = data.config_estoque || {};
        const altaRaw = cfgEst.limiar_alta_rotatividade !== undefined ? parseFloat(cfgEst.limiar_alta_rotatividade) : limiarGlobal;
        const baixaRaw = cfgEst.limiar_baixa_rotatividade !== undefined ? parseFloat(cfgEst.limiar_baixa_rotatividade) : limiarGlobal;

        const cfgMargem = data.config_custos_margem || {};
        const margemRaw = cfgMargem.margem_lucro_padrao_percent !== undefined ? parseFloat(cfgMargem.margem_lucro_padrao_percent) : 50;
        const modoRaw = String(cfgMargem.modo_calculo_margem || 'markup').trim().toLowerCase();

        return {
            configEstoque: {
                limiar_estoque_minimo: limiarGlobal,
                limiar_global_legado: limiarGlobal,
                limiar_alta_rotatividade: Number.isNaN(altaRaw) || altaRaw < 0 ? limiarGlobal : Number(altaRaw),
                limiar_baixa_rotatividade: Number.isNaN(baixaRaw) || baixaRaw < 0 ? limiarGlobal : Number(baixaRaw)
            },
            configCustosMargem: {
                margem_lucro_padrao_percent: Number.isNaN(margemRaw) || margemRaw < 0 ? 50 : Number(margemRaw.toFixed(2)),
                modo_calculo_margem: modoRaw === 'margem_venda' ? 'margem_venda' : 'markup'
            }
        };
    } catch (_) {
        return padrao;
    }
}

/**
 * Converte quantidade entre unidades compatíveis (kg <-> g, L <-> ml).
 * Mantém o valor original se as unidades forem iguais ou não houver conversão direta.
 */
function converterUnidadeQuantidade(quantidade, unidadeOrigem, unidadeDestino) {
    const qtd = Number(parseFloat(quantidade || 0));
    if (Number.isNaN(qtd)) return 0;
    const uOrig = String(unidadeOrigem || '').trim().toLowerCase();
    const uDest = String(unidadeDestino || '').trim().toLowerCase();
    if (!uOrig || !uDest || uOrig === uDest) return Number(qtd.toFixed(6));

    if (uOrig === 'g' && uDest === 'kg') return Number((qtd / 1000).toFixed(6));
    if (uOrig === 'kg' && uDest === 'g') return Number((qtd * 1000).toFixed(6));
    if (uOrig === 'ml' && uDest === 'l') return Number((qtd / 1000).toFixed(6));
    if (uOrig === 'l' && uDest === 'ml') return Number((qtd * 1000).toFixed(6));
    return Number(qtd.toFixed(6));
}

/**
 * Normaliza a classificação de rotatividade ('alta' | 'baixa' | null)
 */
function normalizarRotatividade(valor) {
    const v = String(valor || '').trim().toLowerCase();
    if (v === 'alta') return 'alta';
    if (v === 'baixa') return 'baixa';
    return null;
}

/**
 * Normaliza estoque mínimo individual opcional (number >= 0 ou null)
 */
function normalizarEstoqueMinimoIndividual(valor) {
    if (valor === undefined || valor === null || valor === '') return null;
    const num = parseFloat(valor);
    if (Number.isNaN(num) || num < 0) return null;
    return Number(num);
}

/**
 * Regra de precedência do alerta de estoque mínimo:
 * 1. Estoque mínimo individual do produto (estoque_minimo)
 * 2. Padrão configurado pelo ADMIN para a rotatividade do produto ('alta' ou 'baixa')
 * 3. Limiar global legado (limiar_estoque_minimo)
 */
function calcularLimiarEfetivoProduto(produto, configEstoque) {
    const individual = normalizarEstoqueMinimoIndividual(produto?.estoque_minimo);
    if (individual !== null) {
        return { limiar: individual, origem: 'PRODUTO' };
    }
    const rot = normalizarRotatividade(produto?.rotatividade);
    if (rot === 'alta') {
        return { limiar: Number(configEstoque?.limiar_alta_rotatividade ?? 0), origem: 'ALTA_ROTATIVIDADE' };
    }
    if (rot === 'baixa') {
        return { limiar: Number(configEstoque?.limiar_baixa_rotatividade ?? 0), origem: 'BAIXA_ROTATIVIDADE' };
    }
    return { limiar: Number(configEstoque?.limiar_estoque_minimo ?? 0), origem: 'GLOBAL_LEGADO' };
}

/**
 * Obtém o preço de custo unitário de um insumo (compatível com registros legados que usavam `preco`)
 */
function obterPrecoCustoInsumo(insumo) {
    if (!insumo) return null;
    if (insumo.preco_custo !== undefined && insumo.preco_custo !== null && insumo.preco_custo !== '') {
        const val = parseFloat(insumo.preco_custo);
        return (!Number.isNaN(val) && val > 0) ? Number(val.toFixed(4)) : null;
    }
    if (insumo.tipo_estoque === 'GERAL' && insumo.preco !== undefined && insumo.preco !== null) {
        const val = parseFloat(insumo.preco);
        return (!Number.isNaN(val) && val > 0) ? Number(val.toFixed(4)) : null;
    }
    return null;
}

/**
 * Calcula custo de produção de 1 unidade, lucro, margem e preço sugerido para um item do Estoque Diário
 */
function calcularCustosEMargemDia(produto, mapaInsumos, configCustosMargem) {
    if (!produto || produto.tipo_estoque !== 'DIA') {
        return {};
    }

    const receita = Array.isArray(produto.receita) ? produto.receita : [];
    let custoUnitario = 0;
    const insumosSemCusto = [];

    if (receita.length > 0 && mapaInsumos) {
        for (const item of receita) {
            const ins = mapaInsumos.get(item.insumoId);
            if (!ins) continue;
            const precoCusto = obterPrecoCustoInsumo(ins);
            if (precoCusto === null) {
                insumosSemCusto.push(ins.nome || item.insumoId);
                continue;
            }
            const qtdConvertida = converterUnidadeQuantidade(item.quantidade, item.unidade || ins.unidade, ins.unidade);
            custoUnitario += qtdConvertida * precoCusto;
        }
    } else if (produto.custo_producao_unitario !== undefined && produto.custo_producao_unitario !== null) {
        const salvo = parseFloat(produto.custo_producao_unitario);
        if (!Number.isNaN(salvo) && salvo >= 0) custoUnitario = salvo;
    }

    custoUnitario = Number(custoUnitario.toFixed(2));
    const margemPadrao = Number(configCustosMargem?.margem_lucro_padrao_percent ?? 50);
    const modo = configCustosMargem?.modo_calculo_margem === 'margem_venda' ? 'margem_venda' : 'markup';
    const precoVenda = Number(parseFloat(produto.preco ?? 0));

    let precoSugerido = 0;
    if (custoUnitario > 0) {
        if (modo === 'margem_venda' && margemPadrao < 100) {
            precoSugerido = Number((custoUnitario / (1 - margemPadrao / 100)).toFixed(2));
        } else {
            precoSugerido = Number((custoUnitario * (1 + margemPadrao / 100)).toFixed(2));
        }
    }

    let lucroUnitario = 0;
    let margemCalculada = produto.margem_lucro_percent !== undefined && produto.margem_lucro_percent !== null
        ? Number(parseFloat(produto.margem_lucro_percent).toFixed(2))
        : null;

    if (custoUnitario > 0) {
        lucroUnitario = Number((precoVenda - custoUnitario).toFixed(2));
        if (modo === 'margem_venda') {
            margemCalculada = precoVenda > 0 ? Number((((precoVenda - custoUnitario) / precoVenda) * 100).toFixed(2)) : 0;
        } else {
            margemCalculada = Number((((precoVenda - custoUnitario) / custoUnitario) * 100).toFixed(2));
        }
    }

    return {
        custo_producao_unitario: custoUnitario,
        lucro_unitario: lucroUnitario,
        margem_lucro_percent: margemCalculada,
        preco_sugerido: precoSugerido,
        insumos_sem_custo: insumosSemCusto
    };
}

/**
 * Formata e ordena o array de lotes pela data de validade crescente (regra FEFO: First Expired, First Out).
 * Mantém apenas lotes ativos com quantidade > 0.
 */
function ordenarLotesFEFO(lotesRaw) {
    if (!Array.isArray(lotesRaw)) return [];
    return lotesRaw
        .map(lote => {
            if (!lote || typeof lote !== 'object') return null;
            const numeroLote = String(lote.numeroLote || lote.lote || '').trim();
            const validade = String(lote.validade || lote.dataValidade || '').trim();
            const quantidade = Number(parseFloat(lote.quantidade ?? 0));
            if (!numeroLote || !validade || Number.isNaN(quantidade) || quantidade <= 0) {
                return null;
            }
            return {
                numeroLote,
                validade,
                quantidade: Number(quantidade.toFixed(4))
            };
        })
        .filter(Boolean)
        .sort((a, b) => new Date(a.validade) - new Date(b.validade));
}

/**
 * Calcula a soma total das quantidades dos lotes ativos de um insumo.
 */
function somarEstoqueLotes(lotes) {
    if (!Array.isArray(lotes) || lotes.length === 0) return 0;
    const soma = lotes.reduce((acc, l) => acc + Number(parseFloat(l.quantidade || 0)), 0);
    return Number(soma.toFixed(4));
}

/**
 * Normaliza um produto do Estoque Geral para garantir que possua o array `lotes` ordenado por FEFO
 * e que `estoque` reflita a soma dos lotes ativos (criando um lote inicial sintético caso seja um item legado).
 */
function normalizarLotesInsumo(produto) {
    if (!produto || produto.tipo_estoque !== 'GERAL') {
        return produto;
    }

    let lotes = ordenarLotesFEFO(produto.lotes);
    const estoqueBruto = Number(parseFloat(produto.estoque ?? 0));

    // Compatibilidade com insumos legados já cadastrados sem array `lotes`
    if (lotes.length === 0 && !Array.isArray(produto.lotes) && estoqueBruto > 0) {
        const prefixo = String(produto.nome || 'GER')
            .replace(/[^a-zA-Z0-9]/g, '')
            .substring(0, 1)
            .toUpperCase() || 'G';
        lotes = [
            {
                numeroLote: `LOTE-${prefixo}01`,
                validade: '2026-11-10',
                quantidade: Number(estoqueBruto.toFixed(4))
            }
        ];
    }

    const estoqueTotal = (Array.isArray(produto.lotes) || lotes.length > 0)
        ? somarEstoqueLotes(lotes)
        : Number((Number.isNaN(estoqueBruto) ? 0 : estoqueBruto).toFixed(4));

    return {
        ...produto,
        estoque: estoqueTotal,
        lotes
    };
}

/**
 * Executa o abatimento FEFO em um array de lotes já ordenado por validade crescente.
 * Retorna { lotesRestantes, lotesAbatidos, estoqueNovo }.
 */
function aplicarBaixaFEFO(lotesOrdenados, consumoTotal) {
    let restanteParaAbater = Number(parseFloat(consumoTotal).toFixed(4));
    const lotesClonados = ordenarLotesFEFO(lotesOrdenados).map(l => ({ ...l }));
    const lotesAbatidos = [];

    for (const lote of lotesClonados) {
        if (restanteParaAbater <= 0) break;

        if (lote.quantidade > restanteParaAbater) {
            const abatido = restanteParaAbater;
            lote.quantidade = Number((lote.quantidade - restanteParaAbater).toFixed(4));
            restanteParaAbater = 0;
            lotesAbatidos.push({
                numeroLote: lote.numeroLote,
                validade: lote.validade,
                quantidadeAbatida: abatido,
                quantidadeRestanteNoLote: lote.quantidade
            });
        } else {
            const abatido = lote.quantidade;
            restanteParaAbater = Number((restanteParaAbater - lote.quantidade).toFixed(4));
            lote.quantidade = 0;
            lotesAbatidos.push({
                numeroLote: lote.numeroLote,
                validade: lote.validade,
                quantidadeAbatida: abatido,
                quantidadeRestanteNoLote: 0
            });
        }
    }

    const lotesRestantes = lotesClonados.filter(l => l.quantidade > 0);
    const estoqueNovo = somarEstoqueLotes(lotesRestantes);

    return {
        lotesRestantes,
        lotesAbatidos,
        estoqueNovo,
        restanteParaAbater
    };
}

/**
 * Enriquecimento do produto com cálculo do alerta por precedência (produto > rotatividade > global legado),
 * lotes FEFO, estoqueReservado/estoqueDisponivel (standby) e custos/margem.
 */
function anexarAlertaReestoque(produtoRaw, configEstoque, configCustosMargem = null, mapaInsumos = null) {
    const produto = normalizarLotesInsumo(produtoRaw);
    const qtd = Number(parseFloat(produto.estoque ?? 0));
    const estoqueReservado = Math.max(0, Number(parseFloat(produto.estoqueReservado ?? 0)));
    const estoqueDisponivel = Number(Math.max(0, qtd - estoqueReservado).toFixed(4));

    const cfgEst = typeof configEstoque === 'number'
        ? {
            limiar_estoque_minimo: configEstoque,
            limiar_alta_rotatividade: configEstoque,
            limiar_baixa_rotatividade: configEstoque
        }
        : (configEstoque || { limiar_estoque_minimo: 0, limiar_alta_rotatividade: 0, limiar_baixa_rotatividade: 0 });

    const { limiar: limiarEfetivo, origem: limiarOrigem } = calcularLimiarEfetivoProduto(produto, cfgEst);
    const precisaReestoque = qtd <= limiarEfetivo;

    const enriquecido = {
        ...produto,
        rotatividade: normalizarRotatividade(produto.rotatividade),
        estoque_minimo: normalizarEstoqueMinimoIndividual(produto.estoque_minimo),
        estoqueReservado,
        estoqueDisponivel,
        limiar_estoque_minimo: limiarEfetivo,
        limiar_origem: limiarOrigem,
        precisa_reestoque: precisaReestoque,
        alerta_reestoque: precisaReestoque
            ? (qtd === 0 ? 'ESGOTADO' : 'REESTOQUE_NECESSARIO')
            : null
    };

    if (produto.tipo_estoque === 'GERAL') {
        enriquecido.preco_custo = obterPrecoCustoInsumo(produto);
    } else if (produto.tipo_estoque === 'DIA') {
        const resumoCustos = calcularCustosEMargemDia(produto, mapaInsumos, configCustosMargem);
        Object.assign(enriquecido, resumoCustos);
    }

    return enriquecido;
}

/**
 * Rota pública de leitura do Cardápio Web por tenantId:
 * GET /api/produtos/public/:tenantId
 */
router.get('/public/:tenantId', async (req, res) => {
    try {
        const { tenantId } = req.params;
        if (!tenantId) {
            return res.status(400).json({ error: 'tenantId é obrigatório.' });
        }

        const snapshot = await getProdutosCollection(tenantId).get();
        const produtos = [];
        snapshot.forEach(doc => {
            const p = doc.data();
            if (p.ativo === true && p.tipo_estoque === 'DIA') {
                produtos.push({ id: doc.id, ...p });
            }
        });

        return res.json(produtos);
    } catch (error) {
        console.error('[GET /api/produtos/public/:tenantId] Erro:', error);
        return res.status(500).json({ error: 'Erro ao buscar cardápio público.' });
    }
});

// Todas as rotas abaixo exigem autenticação JWT via Firebase Admin SDK
router.use(authMiddleware);

/**
 * GET /api/produtos
 * Lista todos os produtos em /tenants/${req.tenantId}/produtos
 * Calcula no servidor alerta por precedência (individual > rotatividade > global legado),
 * custos unitários/margem e saldo disponível (estoque - estoqueReservado).
 * Permitido para ADMIN ('adm'), ESTOQUISTA ('repositor') e CAIXA ('caixa').
 */
router.get('/', verificarRole(['adm', 'repositor', 'caixa']), async (req, res) => {
    try {
        const { configEstoque, configCustosMargem } = await obterConfigsTenant(req.tenantId);
        const snapshot = await getProdutosCollection(req.tenantId).get();
        const docsBrutos = [];
        const mapaInsumos = new Map();

        snapshot.forEach(doc => {
            const item = { id: doc.id, ...doc.data() };
            docsBrutos.push(item);
            if (item.tipo_estoque === 'GERAL') {
                mapaInsumos.set(doc.id, item);
            }
        });

        const produtos = docsBrutos.map(item =>
            anexarAlertaReestoque(item, configEstoque, configCustosMargem, mapaInsumos)
        );
        return res.json(produtos);
    } catch (error) {
        console.error('[GET /api/produtos] Erro:', error);
        return res.status(500).json({ error: 'Erro ao listar produtos.' });
    }
});

/**
 * POST /api/produtos/produzir
 * Realiza a produção de lote em Transação ACID no Firestore (db.runTransaction):
 * 1. Multiplica a quantidade de cada insumo na receita (com conversão de unidade) pela quantidade do lote.
 * 2. Verifica saldo suficiente no Estoque Geral (GERAL); aborta com HTTP 400 se insuficiente.
 * 3. Dá baixa por FEFO no Estoque Geral e dá entrada (soma) no Estoque do Dia (DIA).
 * 4. Calcula e retorna o status de alerta de reestoque atualizado.
 * RBAC: Exclusivo para 'adm' e 'repositor' (bloqueia 'caixa' com 403).
 */
router.post('/produzir', verificarRole(['adm', 'repositor']), async (req, res) => {
    const tenantId = req.tenantId;
    const produtoId = String(
        req.body.produtoId || req.body.produtoDiaId || req.body.selectedProdutoId || req.body.id || ''
    ).trim();
    const quantidadeLote = Number(
        parseFloat(req.body.quantidadeLote ?? req.body.quantidadeProduzida ?? req.body.quantidade)
    );

    if (!produtoId) {
        return res.status(400).json({ error: 'Selecione um Produto Pronto (Estoque do Dia) para produzir.' });
    }

    if (Number.isNaN(quantidadeLote) || quantidadeLote <= 0) {
        return res.status(400).json({ error: 'A quantidade do lote a produzir deve ser maior que zero.' });
    }

    try {
        const { configEstoque } = await obterConfigsTenant(tenantId);

        const resultado = await db.runTransaction(async (transaction) => {
            const produtosRef = getProdutosCollection(tenantId);
            const prodProntoRef = produtosRef.doc(produtoId);

            // 1. Leitura do Produto Pronto (Estoque do Dia)
            const prodProntoSnap = await transaction.get(prodProntoRef);
            if (!prodProntoSnap.exists) {
                throw new Error('Produto Pronto não encontrado no inventário.');
            }

            const prodProntoData = prodProntoSnap.data();
            if (prodProntoData.tipo_estoque !== 'DIA') {
                throw new Error('Apenas produtos do Estoque do Dia podem ter lotes produzidos.');
            }

            const receita = Array.isArray(prodProntoData.receita) ? prodProntoData.receita : [];

            // 2. Leitura de todos os insumos da Ficha Técnica (Receita)
            const leiturasInsumos = [];
            for (const itemReceita of receita) {
                const insumoId = String(itemReceita.insumoId || '').trim();
                const qtdPorUnidade = Number(parseFloat(itemReceita.quantidade || 0));
                const unidadeReceita = itemReceita.unidade ? String(itemReceita.unidade).trim() : null;
                if (!insumoId || qtdPorUnidade <= 0) continue;

                const insumoRef = produtosRef.doc(insumoId);
                const insumoSnap = await transaction.get(insumoRef);
                leiturasInsumos.push({ insumoId, qtdPorUnidade, unidadeReceita, insumoRef, insumoSnap });
            }

            // 3. Validação de saldo e cálculo de baixa FEFO de todos os insumos antes de qualquer escrita
            const baixasPlanejadas = [];
            for (const { insumoId, qtdPorUnidade, unidadeReceita, insumoRef, insumoSnap } of leiturasInsumos) {
                if (!insumoSnap.exists) {
                    throw new Error(`Insumo da receita (ID: ${insumoId}) não foi encontrado no Estoque Geral.`);
                }

                const insumoNormalizado = normalizarLotesInsumo(insumoSnap.data());
                const lotesOrdenados = ordenarLotesFEFO(insumoNormalizado.lotes);
                const estoqueInsumoAtual = somarEstoqueLotes(lotesOrdenados);
                const qtdConvertida = converterUnidadeQuantidade(qtdPorUnidade, unidadeReceita || insumoNormalizado.unidade, insumoNormalizado.unidade);
                const consumoTotal = Number((qtdConvertida * quantidadeLote).toFixed(4));

                if (estoqueInsumoAtual < consumoTotal) {
                    throw new Error(
                        `Saldo insuficiente no Estoque Geral para o insumo "${insumoNormalizado.nome}". ` +
                        `Necessário para o lote: ${consumoTotal} ${insumoNormalizado.unidade || 'un'}, ` +
                        `Disponível nos lotes ativos: ${estoqueInsumoAtual} ${insumoNormalizado.unidade || 'un'}.`
                    );
                }

                const { lotesRestantes, lotesAbatidos, estoqueNovo } = aplicarBaixaFEFO(lotesOrdenados, consumoTotal);
                const { limiar: limiarInsumo } = calcularLimiarEfetivoProduto(insumoNormalizado, configEstoque);

                baixasPlanejadas.push({
                    insumoId,
                    insumoRef,
                    nome: insumoNormalizado.nome,
                    unidade: insumoNormalizado.unidade || 'un',
                    consumido: consumoTotal,
                    estoqueAnterior: estoqueInsumoAtual,
                    estoqueNovo,
                    lotesRestantes,
                    lotesAbatidos,
                    precisa_reestoque: estoqueNovo <= limiarInsumo
                });
            }

            // 4. Escrita Atômica: Baixa por FEFO no Estoque Geral e Entrada no Estoque do Dia
            for (const baixa of baixasPlanejadas) {
                transaction.update(baixa.insumoRef, {
                    estoque: baixa.estoqueNovo,
                    lotes: baixa.lotesRestantes
                });
            }

            const estoqueDiaAnterior = Number(parseFloat(prodProntoData.estoque || 0));
            const estoqueDiaNovo = Number((estoqueDiaAnterior + quantidadeLote).toFixed(4));
            const { limiar: limiarProdDia } = calcularLimiarEfetivoProduto(prodProntoData, configEstoque);

            transaction.update(prodProntoRef, {
                estoque: estoqueDiaNovo,
                ultimaProducaoEm: admin.firestore.FieldValue.serverTimestamp()
            });

            return {
                produtoId,
                nomeProduto: prodProntoData.nome,
                quantidadeProduzida: quantidadeLote,
                estoqueDiaAnterior,
                estoqueDiaNovo,
                precisa_reestoque: estoqueDiaNovo <= limiarProdDia,
                limiar_estoque_minimo: limiarProdDia,
                insumosConsumidos: baixasPlanejadas.map(b => ({
                    insumoId: b.insumoId,
                    nome: b.nome,
                    unidade: b.unidade,
                    consumido: b.consumido,
                    estoqueAnterior: b.estoqueAnterior,
                    estoqueNovo: b.estoqueNovo,
                    lotesAbatidos: b.lotesAbatidos,
                    lotesRestantes: b.lotesRestantes,
                    precisa_reestoque: b.precisa_reestoque
                }))
            };
        });

        return res.status(200).json({
            message: `Produção concluída: +${resultado.quantidadeProduzida} un de "${resultado.nomeProduto}" adicionadas ao Estoque do Dia.`,
            ...resultado
        });
    } catch (error) {
        console.error('[POST /api/produtos/produzir] Erro na transação:', error.message);
        return res.status(400).json({
            error: error.message || 'Não foi possível concluir a produção do lote.'
        });
    }
});

/**
 * GET /api/produtos/:id
 * Busca um produto específico em /tenants/${req.tenantId}/produtos/:id
 */
router.get('/:id', verificarRole(['adm', 'repositor', 'caixa']), async (req, res) => {
    try {
        const { configEstoque, configCustosMargem } = await obterConfigsTenant(req.tenantId);
        const produtosRef = getProdutosCollection(req.tenantId);
        const docSnap = await produtosRef.doc(req.params.id).get();
        if (!docSnap.exists) {
            return res.status(404).json({ error: 'Produto não encontrado.' });
        }
        const data = { id: docSnap.id, ...docSnap.data() };
        let mapaInsumos = null;
        if (data.tipo_estoque === 'DIA' && Array.isArray(data.receita) && data.receita.length > 0) {
            const snapTodos = await produtosRef.get();
            mapaInsumos = new Map();
            snapTodos.forEach(d => {
                if (d.data()?.tipo_estoque === 'GERAL') {
                    mapaInsumos.set(d.id, { id: d.id, ...d.data() });
                }
            });
        }
        return res.json(anexarAlertaReestoque(data, configEstoque, configCustosMargem, mapaInsumos));
    } catch (error) {
        console.error('[GET /api/produtos/:id] Erro:', error);
        return res.status(500).json({ error: 'Erro ao buscar produto.' });
    }
});

/**
 * Sanitiza e valida o array de ficha técnica (receita) de um Produto Pronto (DIA)
 * Formato: [{ insumoId: "id_do_produto_estoque_geral", quantidade: number, unidade?: string }]
 */
function sanitizarReceita(receitaRaw, tipo_estoque) {
    if (tipo_estoque !== 'DIA' || !Array.isArray(receitaRaw)) {
        return [];
    }
    const mapa = new Map();
    for (const item of receitaRaw) {
        if (!item || typeof item !== 'object') continue;
        const insumoId = String(item.insumoId || '').trim();
        const quantidade = Number(parseFloat(item.quantidade));
        const unidade = item.unidade ? String(item.unidade).trim() : '';
        if (!insumoId || Number.isNaN(quantidade) || quantidade <= 0) continue;

        const chave = `${insumoId}::${unidade.toLowerCase()}`;
        if (mapa.has(chave)) {
            const anterior = mapa.get(chave);
            anterior.quantidade = Number((anterior.quantidade + quantidade).toFixed(4));
        } else {
            const registro = {
                insumoId,
                quantidade: Number(quantidade.toFixed(4))
            };
            if (unidade) registro.unidade = unidade;
            mapa.set(chave, registro);
        }
    }
    return Array.from(mapa.values());
}

/**
 * Carrega mapa de insumos do Estoque Geral para cálculo de custo de receita no servidor
 */
async function carregarMapaInsumosGerais(produtosRef) {
    const snap = await produtosRef.get();
    const mapa = new Map();
    snap.forEach(doc => {
        const d = doc.data();
        if (d && d.tipo_estoque === 'GERAL') {
            mapa.set(doc.id, { id: doc.id, ...d });
        }
    });
    return mapa;
}

/**
 * POST /api/produtos
 * RBAC: Exclusivo para 'adm' e 'repositor'. Bloqueia 'caixa' com Erro 403.
 */
router.post('/', verificarRole(['adm', 'repositor']), async (req, res) => {
    try {
        const nome = String(req.body.nome || '').trim();
        const categoria = String(req.body.categoria || 'Geral').trim();
        const unidade = String(req.body.unidade || 'un').trim();
        const tipoRaw = String(req.body.tipo_estoque || req.body.destinoEstoque || 'DIA').trim().toUpperCase();
        const tipo_estoque = ['GERAL', 'ESTOQUE_GERAL', 'MATERIA_PRIMA'].includes(tipoRaw) ? 'GERAL' : 'DIA';
        const ativo = req.body.ativo !== undefined ? Boolean(req.body.ativo) : true;
        const rotatividade = normalizarRotatividade(req.body.rotatividade);
        const estoque_minimo = normalizarEstoqueMinimoIndividual(req.body.estoque_minimo);

        const precoInput = req.body.preco !== undefined && req.body.preco !== '' ? parseFloat(req.body.preco) : 0;
        const precoCustoInput = req.body.preco_custo !== undefined && req.body.preco_custo !== ''
            ? parseFloat(req.body.preco_custo)
            : (tipo_estoque === 'GERAL' && req.body.preco !== undefined && req.body.preco !== '' ? parseFloat(req.body.preco) : null);
        const estoque = parseFloat(req.body.estoque ?? req.body.quantidadeLote ?? 0);

        if (!nome) {
            return res.status(400).json({ error: 'O campo nome é obrigatório.' });
        }
        if (Number.isNaN(precoInput) || precoInput < 0) {
            return res.status(400).json({ error: 'O campo preco deve ser um número válido (double).' });
        }
        if (precoCustoInput !== null && (Number.isNaN(precoCustoInput) || precoCustoInput < 0)) {
            return res.status(400).json({ error: 'O campo preço de custo deve ser um número válido (>= 0).' });
        }
        if (Number.isNaN(estoque) || estoque < 0) {
            return res.status(400).json({ error: 'O campo estoque / quantidade do lote deve ser um número válido.' });
        }

        const { configEstoque, configCustosMargem } = await obterConfigsTenant(req.tenantId);
        const produtosRef = getProdutosCollection(req.tenantId);

        if (tipo_estoque === 'GERAL') {
            const numeroLote = String(req.body.numeroLote || '').trim();
            const validade = String(req.body.validade || req.body.dataValidade || '').trim();
            const lotesBody = Array.isArray(req.body.lotes) ? ordenarLotesFEFO(req.body.lotes) : [];

            if (!numeroLote && lotesBody.length === 0) {
                return res.status(400).json({ error: 'Para Matéria-Prima (Estoque Geral), o Número do Lote é obrigatório.' });
            }
            if (!validade && lotesBody.length === 0) {
                return res.status(400).json({ error: 'Para Matéria-Prima (Estoque Geral), a Data de Validade é obrigatória.' });
            }
            if (estoque <= 0 && lotesBody.length === 0) {
                return res.status(400).json({ error: 'A quantidade do lote deve ser maior que zero.' });
            }

            const novosLotesEntrada = lotesBody.length > 0
                ? lotesBody
                : [{ numeroLote, validade, quantidade: Number(estoque.toFixed(4)) }];

            const snapExistentes = await produtosRef.get();
            let docInsumoExistente = null;
            snapExistentes.forEach(doc => {
                const d = doc.data();
                if (
                    d.tipo_estoque === 'GERAL' &&
                    String(d.nome || '').trim().toLowerCase() === nome.toLowerCase()
                ) {
                    docInsumoExistente = { id: doc.id, ref: produtosRef.doc(doc.id), data: d };
                }
            });

            const precoCustoNormalizado = (precoCustoInput !== null && precoCustoInput > 0)
                ? Number(precoCustoInput.toFixed(4))
                : null;

            if (docInsumoExistente) {
                const normalizado = normalizarLotesInsumo(docInsumoExistente.data);
                const lotesCombinados = [...(normalizado.lotes || [])];

                for (const novoLote of novosLotesEntrada) {
                    const idxMesmoLote = lotesCombinados.findIndex(
                        l =>
                            l.numeroLote.toLowerCase() === novoLote.numeroLote.toLowerCase() &&
                            l.validade === novoLote.validade
                    );
                    if (idxMesmoLote >= 0) {
                        lotesCombinados[idxMesmoLote].quantidade = Number(
                            (lotesCombinados[idxMesmoLote].quantidade + novoLote.quantidade).toFixed(4)
                        );
                    } else {
                        lotesCombinados.push(novoLote);
                    }
                }

                const lotesOrdenados = ordenarLotesFEFO(lotesCombinados);
                const estoqueTotal = somarEstoqueLotes(lotesOrdenados);
                const custoFinal = precoCustoNormalizado !== null
                    ? precoCustoNormalizado
                    : obterPrecoCustoInsumo(docInsumoExistente.data);

                const insumoAtualizado = {
                    ...docInsumoExistente.data,
                    ativo: Boolean(ativo),
                    nome: docInsumoExistente.data.nome || String(nome),
                    categoria: String(categoria || docInsumoExistente.data.categoria || 'Geral'),
                    preco: custoFinal !== null ? custoFinal : Number(parseFloat(docInsumoExistente.data.preco || 0)),
                    preco_custo: custoFinal,
                    unidade: String(unidade || docInsumoExistente.data.unidade || 'un'),
                    tipo_estoque: 'GERAL',
                    rotatividade: rotatividade !== null ? rotatividade : normalizarRotatividade(docInsumoExistente.data.rotatividade),
                    estoque_minimo: estoque_minimo !== null ? estoque_minimo : normalizarEstoqueMinimoIndividual(docInsumoExistente.data.estoque_minimo),
                    estoque: estoqueTotal,
                    estoqueReservado: 0,
                    lotes: lotesOrdenados,
                    receita: []
                };

                await docInsumoExistente.ref.set(insumoAtualizado);
                return res.status(201).json(
                    anexarAlertaReestoque({ id: docInsumoExistente.id, ...insumoAtualizado }, configEstoque, configCustosMargem)
                );
            }

            const lotesIniciais = ordenarLotesFEFO(novosLotesEntrada);
            const estoqueTotal = somarEstoqueLotes(lotesIniciais);

            const novoInsumo = {
                ativo: Boolean(ativo),
                nome: String(nome),
                categoria: String(categoria),
                preco: precoCustoNormalizado !== null ? precoCustoNormalizado : 0,
                preco_custo: precoCustoNormalizado,
                estoque: estoqueTotal,
                estoqueReservado: 0,
                unidade: String(unidade),
                tipo_estoque: 'GERAL',
                rotatividade,
                estoque_minimo,
                lotes: lotesIniciais,
                receita: []
            };

            const docRef = await produtosRef.add(novoInsumo);
            return res.status(201).json(anexarAlertaReestoque({ id: docRef.id, ...novoInsumo }, configEstoque, configCustosMargem));
        }

        const receita = sanitizarReceita(req.body.receita, tipo_estoque);
        const mapaInsumos = receita.length > 0 ? await carregarMapaInsumosGerais(produtosRef) : null;
        const margemInformada = req.body.margem_lucro_percent !== undefined && req.body.margem_lucro_percent !== null && req.body.margem_lucro_percent !== ''
            ? Number(parseFloat(req.body.margem_lucro_percent).toFixed(2))
            : null;

        const baseProdutoDia = {
            ativo: Boolean(ativo),
            nome: String(nome),
            categoria: String(categoria),
            preco: Number(parseFloat(precoInput)),
            estoque: Number(parseFloat(estoque)),
            estoqueReservado: 0,
            unidade: String(unidade),
            tipo_estoque: 'DIA',
            rotatividade,
            estoque_minimo,
            receita,
            margem_lucro_percent: !Number.isNaN(margemInformada) ? margemInformada : null
        };

        const custosCalculados = calcularCustosEMargemDia(baseProdutoDia, mapaInsumos, configCustosMargem);
        const novoProduto = {
            ...baseProdutoDia,
            custo_producao_unitario: custosCalculados.custo_producao_unitario ?? 0,
            lucro_unitario: custosCalculados.lucro_unitario ?? 0,
            margem_lucro_percent: custosCalculados.margem_lucro_percent ?? baseProdutoDia.margem_lucro_percent,
            preco_sugerido: custosCalculados.preco_sugerido ?? 0
        };

        const docRef = await produtosRef.add(novoProduto);
        return res.status(201).json(
            anexarAlertaReestoque({ id: docRef.id, ...novoProduto }, configEstoque, configCustosMargem, mapaInsumos)
        );
    } catch (error) {
        console.error('[POST /api/produtos] Erro:', error);
        return res.status(500).json({ error: 'Erro ao cadastrar produto.' });
    }
});

/**
 * PUT /api/produtos/:id
 * RBAC: Exclusivo para 'adm' e 'repositor'. Bloqueia 'caixa' com Erro 403.
 */
router.put('/:id', verificarRole(['adm', 'repositor']), async (req, res) => {
    try {
        const produtosRef = getProdutosCollection(req.tenantId);
        const docRef = produtosRef.doc(req.params.id);
        const docSnap = await docRef.get();

        if (!docSnap.exists) {
            return res.status(404).json({ error: 'Produto não encontrado.' });
        }

        const atual = normalizarLotesInsumo(docSnap.data());
        const { configEstoque, configCustosMargem } = await obterConfigsTenant(req.tenantId);

        const nome = req.body.nome !== undefined ? String(req.body.nome).trim() : atual.nome;
        const categoria = req.body.categoria !== undefined ? String(req.body.categoria).trim() : atual.categoria;
        const unidade = req.body.unidade !== undefined ? String(req.body.unidade).trim() : atual.unidade;
        const tipoRaw = req.body.tipo_estoque !== undefined
            ? String(req.body.tipo_estoque).trim().toUpperCase()
            : String(atual.tipo_estoque || 'DIA').trim().toUpperCase();
        const tipo_estoque = ['GERAL', 'ESTOQUE_GERAL', 'MATERIA_PRIMA'].includes(tipoRaw) ? 'GERAL' : 'DIA';
        const ativo = req.body.ativo !== undefined ? Boolean(req.body.ativo) : Boolean(atual.ativo);

        const rotatividade = req.body.rotatividade !== undefined
            ? normalizarRotatividade(req.body.rotatividade)
            : normalizarRotatividade(atual.rotatividade);
        const estoque_minimo = req.body.estoque_minimo !== undefined
            ? normalizarEstoqueMinimoIndividual(req.body.estoque_minimo)
            : normalizarEstoqueMinimoIndividual(atual.estoque_minimo);

        const preco = req.body.preco !== undefined && req.body.preco !== ''
            ? parseFloat(req.body.preco)
            : parseFloat(atual.preco ?? 0);
        const estoqueInput = req.body.estoque !== undefined ? parseFloat(req.body.estoque) : parseFloat(atual.estoque ?? 0);

        if (!nome) {
            return res.status(400).json({ error: 'O campo nome não pode ser vazio.' });
        }
        if (Number.isNaN(preco) || preco < 0) {
            return res.status(400).json({ error: 'O campo preco deve ser um número válido (double).' });
        }
        if (Number.isNaN(estoqueInput) || estoqueInput < 0) {
            return res.status(400).json({ error: 'O campo estoque deve ser um número válido (double).' });
        }

        if (tipo_estoque === 'GERAL') {
            const numeroLote = String(req.body.numeroLote || '').trim();
            const validade = String(req.body.validade || req.body.dataValidade || '').trim();
            const modoEntradaLote = Boolean(req.body.modoEntradaLote);
            let lotesFinais = Array.isArray(atual.lotes) ? ordenarLotesFEFO(atual.lotes) : [];

            if (Array.isArray(req.body.lotes)) {
                lotesFinais = ordenarLotesFEFO(req.body.lotes);
            } else if (modoEntradaLote) {
                if (!numeroLote || !validade || estoqueInput <= 0) {
                    return res.status(400).json({
                        error: 'Informe Número do Lote, Data de Validade e Quantidade do Lote maior que zero.'
                    });
                }
                const idxMesmo = lotesFinais.findIndex(
                    l => l.numeroLote.toLowerCase() === numeroLote.toLowerCase() && l.validade === validade
                );
                if (idxMesmo >= 0) {
                    lotesFinais[idxMesmo].quantidade = Number(
                        (lotesFinais[idxMesmo].quantidade + estoqueInput).toFixed(4)
                    );
                } else {
                    lotesFinais.push({
                        numeroLote,
                        validade,
                        quantidade: Number(estoqueInput.toFixed(4))
                    });
                }
                lotesFinais = ordenarLotesFEFO(lotesFinais);
            } else if (numeroLote && validade) {
                if (lotesFinais.length <= 1) {
                    lotesFinais = estoqueInput > 0
                        ? [{ numeroLote, validade, quantidade: Number(estoqueInput.toFixed(4)) }]
                        : [];
                } else {
                    lotesFinais[0] = {
                        numeroLote,
                        validade,
                        quantidade: Number(estoqueInput.toFixed(4))
                    };
                    lotesFinais = ordenarLotesFEFO(lotesFinais);
                }
            }

            const estoqueCalculado = somarEstoqueLotes(lotesFinais);

            let precoCustoFinal;
            if (req.body.preco_custo !== undefined) {
                if (req.body.preco_custo === '' || req.body.preco_custo === null) {
                    precoCustoFinal = null;
                } else {
                    const pc = parseFloat(req.body.preco_custo);
                    if (Number.isNaN(pc) || pc < 0) {
                        return res.status(400).json({ error: 'O campo preço de custo deve ser um número válido (>= 0).' });
                    }
                    precoCustoFinal = pc > 0 ? Number(pc.toFixed(4)) : null;
                }
            } else if (req.body.preco !== undefined) {
                precoCustoFinal = preco > 0 ? Number(preco.toFixed(4)) : null;
            } else {
                precoCustoFinal = obterPrecoCustoInsumo(atual);
            }

            const insumoAtualizado = {
                ativo: Boolean(ativo),
                nome: String(nome),
                categoria: String(categoria),
                preco: precoCustoFinal !== null ? precoCustoFinal : 0,
                preco_custo: precoCustoFinal,
                estoque: estoqueCalculado,
                estoqueReservado: 0,
                unidade: String(unidade),
                tipo_estoque: 'GERAL',
                rotatividade,
                estoque_minimo,
                lotes: lotesFinais,
                receita: []
            };

            await docRef.set(insumoAtualizado);
            return res.json(anexarAlertaReestoque({ id: docRef.id, ...insumoAtualizado }, configEstoque, configCustosMargem));
        }

        const receita = req.body.receita !== undefined
            ? sanitizarReceita(req.body.receita, tipo_estoque)
            : sanitizarReceita(atual.receita, tipo_estoque);
        const mapaInsumos = receita.length > 0 ? await carregarMapaInsumosGerais(produtosRef) : null;
        const estoqueReservadoPreservado = Math.max(0, Number(parseFloat(atual.estoqueReservado ?? 0)));

        const margemInformada = req.body.margem_lucro_percent !== undefined
            ? (req.body.margem_lucro_percent === null || req.body.margem_lucro_percent === ''
                ? null
                : Number(parseFloat(req.body.margem_lucro_percent).toFixed(2)))
            : (atual.margem_lucro_percent ?? null);

        const baseProdutoAtualizado = {
            ativo: Boolean(ativo),
            nome: String(nome),
            categoria: String(categoria),
            preco: Number(parseFloat(preco)),
            estoque: Number(parseFloat(estoqueInput)),
            estoqueReservado: estoqueReservadoPreservado,
            unidade: String(unidade),
            tipo_estoque: 'DIA',
            rotatividade,
            estoque_minimo,
            receita,
            margem_lucro_percent: !Number.isNaN(margemInformada) ? margemInformada : null
        };

        const custosCalculados = calcularCustosEMargemDia(baseProdutoAtualizado, mapaInsumos, configCustosMargem);
        const produtoAtualizado = {
            ...baseProdutoAtualizado,
            custo_producao_unitario: custosCalculados.custo_producao_unitario ?? 0,
            lucro_unitario: custosCalculados.lucro_unitario ?? 0,
            margem_lucro_percent: custosCalculados.margem_lucro_percent ?? baseProdutoAtualizado.margem_lucro_percent,
            preco_sugerido: custosCalculados.preco_sugerido ?? 0
        };

        await docRef.set(produtoAtualizado);
        return res.json(
            anexarAlertaReestoque({ id: docRef.id, ...produtoAtualizado }, configEstoque, configCustosMargem, mapaInsumos)
        );
    } catch (error) {
        console.error('[PUT /api/produtos/:id] Erro:', error);
        return res.status(500).json({ error: 'Erro ao atualizar produto.' });
    }
});

/**
 * DELETE /api/produtos/:id
 * RBAC: Exclusivo para 'adm' e 'repositor'. Bloqueia 'caixa' com Erro 403.
 */
router.delete('/:id', verificarRole(['adm', 'repositor']), async (req, res) => {
    try {
        const docRef = getProdutosCollection(req.tenantId).doc(req.params.id);
        await docRef.delete();
        return res.json({ deleted: true, id: req.params.id });
    } catch (error) {
        console.error('[DELETE /api/produtos/:id] Erro:', error);
        return res.status(500).json({ error: 'Erro ao excluir produto.' });
    }
});

module.exports = router;
