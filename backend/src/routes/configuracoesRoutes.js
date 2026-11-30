const path = require('path');
const backendNodeModules = path.join(__dirname, '..', '..', 'node_modules');
if (!module.paths.includes(backendNodeModules)) {
    module.paths.unshift(backendNodeModules);
}

const express = require('express');
const router = express.Router();
const { admin } = require('../config/firebase');
const { authMiddleware, requireRole } = require('../middlewares/authMiddleware');

router.use(authMiddleware);

/**
 * GET /api/configuracoes/fidelidade
 * Retorna o objeto config_fidelidade do documento /tenants/{tenantId}
 * Permitido para ADMIN e CAIXA (bloqueado para REPOSITOR/ESTOQUISTA)
 */
router.get('/fidelidade', requireRole('ADMIN', 'CAIXA'), async (req, res) => {
    try {
        const tenantId = req.tenantId;
        const tenantRef = admin.firestore().collection('tenants').doc(tenantId);
        const tenantSnap = await tenantRef.get();

        const defaultConfig = {
            ativo: true,
            valor_minimo_ponto: 0.0,
            meta_compras_premio: 10,
            descricao_premio: 'Prêmio Fidelidade'
        };

        if (!tenantSnap.exists) {
            await tenantRef.set({
                nomeFantasia: 'Estocaí Comércio',
                ativo: true,
                criadoEm: admin.firestore.FieldValue.serverTimestamp(),
                config_fidelidade: defaultConfig
            });
            return res.json(defaultConfig);
        }

        const data = tenantSnap.data() || {};
        const config = data.config_fidelidade || defaultConfig;
        const limiar_estoque_minimo = Number(parseFloat(data.limiar_estoque_minimo ?? 0));

        return res.json({
            ativo: config.ativo !== undefined ? Boolean(config.ativo) : true,
            valor_minimo_ponto: Number(parseFloat(config.valor_minimo_ponto ?? 0.0)),
            meta_compras_premio: parseInt(config.meta_compras_premio ?? 10, 10),
            descricao_premio: String(config.descricao_premio || 'Prêmio Fidelidade'),
            limiar_estoque_minimo: Number.isNaN(limiar_estoque_minimo) ? 0 : limiar_estoque_minimo
        });
    } catch (error) {
        console.error('[GET /api/configuracoes/fidelidade] Erro:', error);
        return res.status(500).json({ error: 'Erro ao buscar configurações de fidelidade.' });
    }
});

/**
 * PUT /api/configuracoes/fidelidade
 * Exclusivo para perfil ADMIN (adm).
 * Atualiza apenas os campos de config_fidelidade em /tenants/{tenantId} usando dot notation.
 */
router.put('/fidelidade', requireRole('ADMIN'), async (req, res) => {
    try {
        const tenantId = req.tenantId;
        const ativo = Boolean(req.body.ativo);
        const valor_minimo_ponto = Number(parseFloat(req.body.valor_minimo_ponto));
        const meta_compras_premio = parseInt(req.body.meta_compras_premio, 10);
        const descricao_premio = String(req.body.descricao_premio || 'Prêmio Fidelidade').trim() || 'Prêmio Fidelidade';
        const possuiLimiar = req.body.limiar_estoque_minimo !== undefined;
        const limiar_estoque_minimo = possuiLimiar ? Number(parseFloat(req.body.limiar_estoque_minimo)) : undefined;

        if (Number.isNaN(valor_minimo_ponto) || valor_minimo_ponto < 0) {
            return res.status(400).json({ error: 'O valor mínimo para pontuar deve ser um número maior ou igual a zero.' });
        }

        if (Number.isNaN(meta_compras_premio) || meta_compras_premio < 1) {
            return res.status(400).json({ error: 'A meta de compras para o prêmio deve ser de no mínimo 1 compra.' });
        }

        if (possuiLimiar && (Number.isNaN(limiar_estoque_minimo) || limiar_estoque_minimo < 0)) {
            return res.status(400).json({ error: 'O limiar de estoque mínimo deve ser um número maior ou igual a zero.' });
        }

        const tenantRef = admin.firestore().collection('tenants').doc(tenantId);
        const tenantSnap = await tenantRef.get();

        if (!tenantSnap.exists) {
            await tenantRef.set({
                nomeFantasia: 'Estocaí Comércio',
                ativo: true,
                criadoEm: admin.firestore.FieldValue.serverTimestamp(),
                limiar_estoque_minimo: possuiLimiar ? limiar_estoque_minimo : 0,
                config_fidelidade: {
                    valor_minimo_ponto,
                    meta_compras_premio,
                    descricao_premio,
                    ativo
                }
            });
        } else {
            const camposUpdate = {
                'config_fidelidade.valor_minimo_ponto': valor_minimo_ponto,
                'config_fidelidade.meta_compras_premio': meta_compras_premio,
                'config_fidelidade.descricao_premio': descricao_premio,
                'config_fidelidade.ativo': ativo
            };
            if (possuiLimiar) {
                camposUpdate.limiar_estoque_minimo = limiar_estoque_minimo;
            }
            await admin.firestore().collection('tenants').doc(tenantId).update(camposUpdate);
        }

        const atualizadoSnap = await tenantRef.get();
        const limiarAtual = Number(parseFloat(atualizadoSnap.data()?.limiar_estoque_minimo ?? 0));

        return res.json({
            ativo,
            valor_minimo_ponto,
            meta_compras_premio,
            descricao_premio,
            limiar_estoque_minimo: Number.isNaN(limiarAtual) ? 0 : limiarAtual
        });
    } catch (error) {
        console.error('[PUT /api/configuracoes/fidelidade] Erro:', error);
        return res.status(500).json({ error: 'Erro ao atualizar configurações de fidelidade.' });
    }
});

/**
 * Helper: normaliza configurações de limiar de estoque por rotatividade + fallback global legado
 */
function normalizarConfigEstoque(data = {}) {
    const legado = Number(parseFloat(data.limiar_estoque_minimo ?? data.config_estoque?.limiar_global_legado ?? 0));
    const limiarGlobal = Number.isNaN(legado) || legado < 0 ? 0 : legado;

    const cfg = data.config_estoque || {};
    const altaRaw = cfg.limiar_alta_rotatividade !== undefined ? parseFloat(cfg.limiar_alta_rotatividade) : limiarGlobal;
    const baixaRaw = cfg.limiar_baixa_rotatividade !== undefined ? parseFloat(cfg.limiar_baixa_rotatividade) : limiarGlobal;

    return {
        limiar_estoque_minimo: limiarGlobal,
        limiar_global_legado: limiarGlobal,
        limiar_alta_rotatividade: Number.isNaN(altaRaw) || altaRaw < 0 ? limiarGlobal : Number(altaRaw),
        limiar_baixa_rotatividade: Number.isNaN(baixaRaw) || baixaRaw < 0 ? limiarGlobal : Number(baixaRaw)
    };
}

/**
 * Helper: normaliza configurações de custos e margem de lucro padrão do tenant
 */
function normalizarConfigCustosMargem(data = {}) {
    const cfg = data.config_custos_margem || {};
    const margemRaw = cfg.margem_lucro_padrao_percent !== undefined
        ? parseFloat(cfg.margem_lucro_padrao_percent)
        : 50;
    const margemPadrao = Number.isNaN(margemRaw) || margemRaw < 0 ? 50 : Number(margemRaw.toFixed(2));
    const modoRaw = String(cfg.modo_calculo_margem || 'markup').trim().toLowerCase();
    const modoCalculo = modoRaw === 'margem_venda' ? 'margem_venda' : 'markup';

    return {
        margem_lucro_padrao_percent: margemPadrao,
        modo_calculo_margem: modoCalculo
    };
}

/**
 * GET /api/configuracoes/estoque
 * Retorna os limiares de estoque mínimo (alta rotatividade, baixa rotatividade e global legado)
 * Permitido para ADMIN, ESTOQUISTA e CAIXA
 */
router.get('/estoque', requireRole('ADMIN', 'ESTOQUISTA', 'CAIXA'), async (req, res) => {
    try {
        const tenantId = req.tenantId;
        const tenantRef = admin.firestore().collection('tenants').doc(tenantId);
        const tenantSnap = await tenantRef.get();

        if (!tenantSnap.exists) {
            return res.json(normalizarConfigEstoque({}));
        }

        const data = tenantSnap.data() || {};
        return res.json(normalizarConfigEstoque(data));
    } catch (error) {
        console.error('[GET /api/configuracoes/estoque] Erro:', error);
        return res.status(500).json({ error: 'Erro ao buscar configuração de limiar de estoque.' });
    }
});

/**
 * PUT /api/configuracoes/estoque
 * Exclusivo para ADMIN (adm): Atualiza limiares por rotatividade (alta/baixa) e fallback global legado
 */
router.put('/estoque', requireRole('ADMIN'), async (req, res) => {
    try {
        const tenantId = req.tenantId;
        const tenantRef = admin.firestore().collection('tenants').doc(tenantId);
        const tenantSnap = await tenantRef.get();
        const atual = tenantSnap.exists ? (tenantSnap.data() || {}) : {};
        const normAtual = normalizarConfigEstoque(atual);

        const limiarGlobalRaw = req.body.limiar_estoque_minimo !== undefined
            ? parseFloat(req.body.limiar_estoque_minimo)
            : (req.body.limiar_global_legado !== undefined ? parseFloat(req.body.limiar_global_legado) : normAtual.limiar_estoque_minimo);
        const limiarAltaRaw = req.body.limiar_alta_rotatividade !== undefined
            ? parseFloat(req.body.limiar_alta_rotatividade)
            : normAtual.limiar_alta_rotatividade;
        const limiarBaixaRaw = req.body.limiar_baixa_rotatividade !== undefined
            ? parseFloat(req.body.limiar_baixa_rotatividade)
            : normAtual.limiar_baixa_rotatividade;

        if (Number.isNaN(limiarGlobalRaw) || limiarGlobalRaw < 0) {
            return res.status(400).json({ error: 'O limiar global legado deve ser um número maior ou igual a zero.' });
        }
        if (Number.isNaN(limiarAltaRaw) || limiarAltaRaw < 0) {
            return res.status(400).json({ error: 'O limiar para Alta Rotatividade deve ser um número maior ou igual a zero.' });
        }
        if (Number.isNaN(limiarBaixaRaw) || limiarBaixaRaw < 0) {
            return res.status(400).json({ error: 'O limiar para Baixa Rotatividade deve ser um número maior ou igual a zero.' });
        }

        const limiar_estoque_minimo = Number(limiarGlobalRaw);
        const config_estoque = {
            limiar_alta_rotatividade: Number(limiarAltaRaw),
            limiar_baixa_rotatividade: Number(limiarBaixaRaw),
            limiar_global_legado: limiar_estoque_minimo
        };

        if (!tenantSnap.exists) {
            await tenantRef.set({
                nomeFantasia: 'Estocaí Comércio',
                ativo: true,
                criadoEm: admin.firestore.FieldValue.serverTimestamp(),
                limiar_estoque_minimo,
                config_estoque,
                config_fidelidade: {
                    meta_compras_premio: 10,
                    valor_minimo_ponto: 0.0,
                    descricao_premio: 'Prêmio Fidelidade',
                    ativo: true
                }
            });
        } else {
            await admin.firestore().collection('tenants').doc(tenantId).update({
                limiar_estoque_minimo,
                config_estoque
            });
        }

        return res.json({
            limiar_estoque_minimo,
            ...config_estoque
        });
    } catch (error) {
        console.error('[PUT /api/configuracoes/estoque] Erro:', error);
        return res.status(500).json({ error: 'Erro ao atualizar limiares de estoque mínimo.' });
    }
});

/**
 * GET /api/configuracoes/custos-margem
 * Retorna parâmetros administrativos de custo e margem de lucro padrão
 * Permitido para ADMIN, ESTOQUISTA e CAIXA (somente leitura para não-ADMIN)
 */
router.get('/custos-margem', requireRole('ADMIN', 'ESTOQUISTA', 'CAIXA'), async (req, res) => {
    try {
        const tenantId = req.tenantId;
        const tenantRef = admin.firestore().collection('tenants').doc(tenantId);
        const tenantSnap = await tenantRef.get();

        if (!tenantSnap.exists) {
            return res.json(normalizarConfigCustosMargem({}));
        }

        return res.json(normalizarConfigCustosMargem(tenantSnap.data() || {}));
    } catch (error) {
        console.error('[GET /api/configuracoes/custos-margem] Erro:', error);
        return res.status(500).json({ error: 'Erro ao buscar parâmetros de custo e margem.' });
    }
});

/**
 * PUT /api/configuracoes/custos-margem
 * Exclusivo para ADMIN (adm): Atualiza margem padrão (%) e método de cálculo de margem
 */
router.put('/custos-margem', requireRole('ADMIN'), async (req, res) => {
    try {
        const tenantId = req.tenantId;
        const margemRaw = parseFloat(req.body.margem_lucro_padrao_percent);
        const modoRaw = String(req.body.modo_calculo_margem || 'markup').trim().toLowerCase();
        const modo_calculo_margem = modoRaw === 'margem_venda' ? 'margem_venda' : 'markup';

        if (Number.isNaN(margemRaw) || margemRaw < 0) {
            return res.status(400).json({ error: 'A margem de lucro padrão deve ser um percentual maior ou igual a 0%.' });
        }
        if (modo_calculo_margem === 'margem_venda' && margemRaw >= 100) {
            return res.status(400).json({ error: 'No modo Margem sobre Preço de Venda, o percentual deve ser menor que 100%.' });
        }

        const config_custos_margem = {
            margem_lucro_padrao_percent: Number(margemRaw.toFixed(2)),
            modo_calculo_margem
        };

        const tenantRef = admin.firestore().collection('tenants').doc(tenantId);
        const tenantSnap = await tenantRef.get();

        if (!tenantSnap.exists) {
            await tenantRef.set({
                nomeFantasia: 'Estocaí Comércio',
                ativo: true,
                criadoEm: admin.firestore.FieldValue.serverTimestamp(),
                limiar_estoque_minimo: 0,
                config_custos_margem,
                config_fidelidade: {
                    meta_compras_premio: 10,
                    valor_minimo_ponto: 0.0,
                    descricao_premio: 'Prêmio Fidelidade',
                    ativo: true
                }
            });
        } else {
            await admin.firestore().collection('tenants').doc(tenantId).update({
                config_custos_margem
            });
        }

        return res.json(config_custos_margem);
    } catch (error) {
        console.error('[PUT /api/configuracoes/custos-margem] Erro:', error);
        return res.status(500).json({ error: 'Erro ao atualizar parâmetros de custo e margem.' });
    }
});

module.exports = router;
