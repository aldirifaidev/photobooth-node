// server.js – high quality tanpa artefak kotak-kotak tambahan
const express = require("express");
const sharp = require("sharp");
const path = require("path");
const fs = require("fs");
const axios = require("axios");
require("dotenv").config();

const app = express();

app.use(express.json({ limit: "10mb" }));
app.use(express.static("public"));
app.use("/output", express.static("output"));

/**
 * KONFIG API PANEL
 */
const BASE_URL = "https://panel.appwarnaindonesia.com";
const API_BEARER_TOKEN = process.env.API_BEARER_TOKEN;

console.log("API_BEARER_TOKEN:", API_BEARER_TOKEN ? "OK" : "MISSING");

const API_HEADERS = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${API_BEARER_TOKEN}`,
};

/**
 * SHARP GLOBAL
 */
sharp.cache(true);
sharp.concurrency(0);
sharp.simd(true);
// hindari fast shrink supaya resize pakai kernel penuh (lebih halus)
sharp.fastShrinkOnLoad = false;

/**
 * Helper HTTP pakai axios
 */
async function getJson(url) {
    const res = await axios.get(url, { headers: API_HEADERS });
    return res.data;
}

async function getBuffer(url) {
    const res = await axios.get(url, {
        responseType: "arraybuffer",
        validateStatus: () => true,
    });

    if (res.status !== 200) {
        console.error("Gagal ambil buffer:", url, res.status);
        throw new Error(`Failed to fetch buffer: ${res.status}`);
    }

    return Buffer.from(res.data);
}

/**
 * STEP 0–1
 * token -> sell-token -> camera/images
 */
app.post("/api/fetch-images", async (req, res) => {
    try {
        const { token } = req.body;

        if (!token || !/^[A-Z0-9]{6}$/.test(token)) {
            return res.status(400).json({
                result: false,
                message: "Token harus 6 karakter uppercase huruf/angka.",
            });
        }

        const tokenUrl = `${BASE_URL}/connector/api/order/sell-token/${token}`;
        const tokenResp = await getJson(tokenUrl);

        if (!tokenResp.result) {
            return res.status(400).json({
                result: false,
                message: tokenResp.message || "Token tidak valid.",
            });
        }

        const tokenData = tokenResp.data || {};
        const userId = tokenData.contact_id;
        const tokenId = token;

        console.log("sell-token OK:", { userId, tokenId });

        if (!userId || !tokenId) {
            return res.status(500).json({
                result: false,
                message:
                    "Field user_id / token_id tidak ditemukan di response sell-token. Sesuaikan mapping di server.js.",
                raw: tokenResp,
            });
        }

        const imgUrl = `${BASE_URL}/connector/api/camera/images?user_id=${encodeURIComponent(
            userId
        )}&token_id=${encodeURIComponent(tokenId)}&type=raw`;

        const imgResp = await getJson(imgUrl);

        if (!imgResp.result) {
            return res.status(400).json({
                result: false,
                message: imgResp.message || "Gagal mengambil gambar.",
            });
        }

        return res.json({
            result: true,
            message: "OK",
            data: imgResp.data || [],
            meta: { user_id: userId, token_id: tokenId },
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({
            result: false,
            message: "Terjadi error saat fetch images.",
            error: err.message,
        });
    }
});

/**
 * LIST STICKER
 */
app.get("/api/stickers", async (req, res) => {
    try {
        const url = `${BASE_URL}/connector/api/camera/sticker`;
        const data = await getJson(url);

        if (!data.result) {
            return res.status(400).json({
                result: false,
                message: data.message || "Gagal mengambil sticker.",
            });
        }

        const list = (data.data || []).filter((s) => s.status === 1);

        return res.json({
            result: true,
            message: "OK",
            data: list,
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({
            result: false,
            message: "Terjadi error saat fetch sticker.",
            error: err.message,
        });
    }
});

/**
 * LIST FILTER
 */
app.get("/api/filters", async (req, res) => {
    try {
        const url = `${BASE_URL}/connector/api/camera/filter`;
        const data = await getJson(url);

        if (!data.result) {
            return res.status(400).json({
                result: false,
                message: data.message || "Gagal mengambil filter.",
            });
        }

        const list = (data.data || []).filter((f) => f.status === 1);

        return res.json({
            result: true,
            message: "OK",
            data: list,
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({
            result: false,
            message: "Terjadi error saat fetch filter.",
            error: err.message,
        });
    }
});

/**
 * HELPER FILTER SHARP – aman (fallback ke original kalau error)
 */
function applyFilterSharp(instance, filterKey) {
    if (!filterKey || filterKey === "none") return instance;

    try {
        const key = String(filterKey).toLowerCase();

        if (key === "beauty") {
            return instance
                .modulate({ saturation: 1.08, brightness: 1.03 })
                .gamma(0.97);
        }

        if (key === "api:grayscale") return instance.grayscale();

        if (key === "api:dingin") {
            return instance.modulate({
                saturation: 1.05,
                brightness: 1.02,
                hue: -15,
            });
        }

        if (key === "api:vintage") {
            return instance
                .modulate({ saturation: 0.9, brightness: 1.05, hue: 10 })
                .gamma(0.9);
        }

        if (key === "api:malam") {
            return instance
                .modulate({ brightness: 0.9, saturation: 1.1 })
                .linear(1.08, -4);
        }

        if (key === "api:hangat") {
            return instance.modulate({ saturation: 1.12, hue: 8 });
        }

        if (key === "api:cerah") {
            return instance.modulate({ brightness: 1.1, saturation: 1.04 });
        }

        return instance;
    } catch (e) {
        console.error("applyFilterSharp error:", e.message);
        return instance;
    }
}

/**
 * STEP 7
 * Compose JPG 4R dari foto terpilih + sticker
 */
app.post("/api/export-collage", async (req, res) => {
    try {
        const { images, filter, layout, bgColor, stickers } = req.body;

        if (!Array.isArray(images) || images.length === 0) {
            return res.status(400).json({
                result: false,
                message: "Minimal pilih 1 foto.",
            });
        }

        console.log("export-collage images:", images.length, "filter:", filter);

        // ==== HI-RES canvas, bisa diturunkan kalau terlalu besar ====
        const BASE_W = 5400; // 6 inch * 900
        const BASE_H = 3600; // 4 inch * 900

        // Layout proporsional terhadap canvas
        const LAYOUTS = {
            "2-grid": (W, H) => {
                const padding = Math.round(W * 0.06);
                const gap = Math.round(W * 0.03);
                const innerW = W - padding * 2;
                const innerH = H - padding * 2;
                const cellW = (innerW - gap) / 2;
                const cellH = innerH;
                return [
                    { x: padding, y: padding, w: cellW, h: cellH },
                    {
                        x: padding + cellW + gap,
                        y: padding,
                        w: cellW,
                        h: cellH,
                    },
                ];
            },
            "4-grid": (W, H) => {
                const padding = Math.round(W * 0.06);
                const gap = Math.round(W * 0.03);
                const innerW = W - padding * 2;
                const innerH = H - padding * 2;
                const cellW = (innerW - gap) / 2;
                const cellH = (innerH - gap) / 2;
                return [
                    { x: padding, y: padding, w: cellW, h: cellH },
                    {
                        x: padding + cellW + gap,
                        y: padding,
                        w: cellW,
                        h: cellH,
                    },
                    {
                        x: padding,
                        y: padding + cellH + gap,
                        w: cellW,
                        h: cellH,
                    },
                    {
                        x: padding + cellW + gap,
                        y: padding + cellH + gap,
                        w: cellW,
                        h: cellH,
                    },
                ];
            },
            "6-grid": (W, H) => {
                const padding = Math.round(W * 0.06);
                const gap = Math.round(W * 0.025);
                const innerW = W - padding * 2;
                const innerH = H - padding * 2;
                const cellW = (innerW - gap * 2) / 3;
                const cellH = (innerH - gap) / 2;
                const frames = [];
                for (let row = 0; row < 2; row++) {
                    for (let col = 0; col < 3; col++) {
                        frames.push({
                            x: padding + col * (cellW + gap),
                            y: padding + row * (cellH + gap),
                            w: cellW,
                            h: cellH,
                        });
                    }
                }
                return frames;
            },
        };

        const layoutKey = layout || "4-grid";
        const layoutFn = LAYOUTS[layoutKey] || LAYOUTS["4-grid"];
        const frames = layoutFn(BASE_W, BASE_H);

        // ====== DOWNLOAD FOTO ======
        const buffers = [];
        for (const url of images) {
            const buf = await getBuffer(url);
            buffers.push(buf);
        }

        // ==== Composite foto – intermediate PNG (lossless) ====
        const photoComposite = [];
        const count = Math.min(buffers.length, frames.length);

        for (let i = 0; i < count; i++) {
            const frame = frames[i];
            const srcBuf = buffers[i];

            let img = sharp(srcBuf).rotate();

            img = img.resize({
                width: Math.round(frame.w),
                height: Math.round(frame.h),
                fit: "cover",
                withoutEnlargement: false,
                kernel: sharp.kernel.lanczos3,
                fastShrinkOnLoad: false,
            });

            img = applyFilterSharp(img, filter);

            // IMPORTANT: simpan sebagai PNG lossless supaya tidak ada JPEG
            // re-encode kedua sebelum kolase disimpan
            const buf = await img
                .png({
                    compressionLevel: 0, // no extra blur dari kompresi
                })
                .toBuffer();

            photoComposite.push({
                input: buf,
                left: Math.round(frame.x),
                top: Math.round(frame.y),
            });
        }

        if (!fs.existsSync("output")) fs.mkdirSync("output");

        const filename = `collage-${Date.now()}.jpg`;
        const outputPath = path.join("output", filename);

        const bg = bgColor || "#ff0000";

        let base = sharp({
            create: {
                width: BASE_W,
                height: BASE_H,
                channels: 3,
                background: bg,
            },
        }).withMetadata({ density: 900 });

        // ==== Sticker (koordinat relatif, PNG transparan) ====
        const stickerComposites = [];
        if (Array.isArray(stickers) && stickers.length > 0) {
            for (const st of stickers) {
                if (!st || !st.url) continue;

                try {
                    const normX = typeof st.x === "number" ? st.x : 0;
                    const normY = typeof st.y === "number" ? st.y : 0;
                    const normW =
                        typeof st.width === "number" && st.width > 0
                            ? st.width
                            : 0.2;
                    const normH =
                        typeof st.height === "number" && st.height > 0
                            ? st.height
                            : normW;

                    const absW = Math.max(10, Math.round(normW * BASE_W));
                    const absH = Math.max(10, Math.round(normH * BASE_H));
                    const absX = Math.round(normX * BASE_W);
                    const absY = Math.round(normY * BASE_H);

                    const rawSticker = await getBuffer(st.url);

                    let stickerImg = sharp(rawSticker).resize({
                        width: absW,
                        height: absH,
                        fit: "contain",
                        withoutEnlargement: false,
                        kernel: sharp.kernel.lanczos3,
                        fastShrinkOnLoad: false,
                        background: { r: 0, g: 0, b: 0, alpha: 0 },
                    });

                    const stickerBuf = await stickerImg
                        .png({
                            compressionLevel: 9,
                            adaptiveFiltering: true,
                        })
                        .toBuffer();

                    stickerComposites.push({
                        input: stickerBuf,
                        left: absX,
                        top: absY,
                    });
                } catch (err) {
                    console.error("Gagal proses sticker:", st.url, err.message);
                }
            }
        }

        const allLayers = [...photoComposite, ...stickerComposites];
        if (allLayers.length) {
            base = base.composite(allLayers);
        }

        // 👉 OUTPUT JPG – satu kali encode, kualitas maksimal
        await base
            .jpeg({
                quality: 100,
                chromaSubsampling: "4:4:4",
                mozjpeg: false, // pakai encoder bawaan yang lebih halus
                progressive: false,
            })
            .toFile(outputPath);

        res.json({
            result: true,
            message: "Berhasil generate kolase JPG 4R hi-res.",
            url: `/output/${filename}`,
            width: BASE_W,
            height: BASE_H,
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({
            result: false,
            message: "Gagal generate kolase.",
            error: err.message,
        });
    }
});

const PORT = 3000;
app.listen(PORT, () => {
    console.log(`Server running di http://localhost:${PORT}`);
});
