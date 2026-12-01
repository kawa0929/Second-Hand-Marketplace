// 只在非 Vercel 環境下才執行 dotenv，減少啟動負擔
if (!process.env.VERCEL) {
    require('dotenv').config();
}
const express = require('express');
const cors = require('cors');
const admin = require('firebase-admin');
const bcrypt = require('bcryptjs');
const axios = require('axios');
const { GoogleGenerativeAI } = require("@google/generative-ai");
const { Storage } = require('@google-cloud/storage');

// 違禁品關鍵字清單
const BANNED_KEYWORDS = [
    '炸藥', '槍械', '手槍', '子彈', '毒品', '大麻', '安非他命',
    '海洛因', '迷藥', '催情水', '贓車', '仿冒品', '色情', '仿冒品', '贓物'
];

// --- 1. 初始化 Firebase -------------------
if (process.env.GCP_PRIVATE_KEY) {
    // Vercel 雲端環境：使用環境變數
    admin.initializeApp({
        credential: admin.credential.cert({
            projectId: process.env.GCP_PROJECT_ID,
            clientEmail: process.env.GCP_CLIENT_EMAIL,
            privateKey: process.env.GCP_PRIVATE_KEY.replace(/\\n/g, '\n'),
        })
    });
} else {
    // 本機環境：讀取實體 JSON 檔案 (請確保你的檔名是 firebase-key.json)
    const serviceAccount = require('./firebase-key.json');
    admin.initializeApp({
        credential: admin.credential.cert(serviceAccount)
    });
}
const db = admin.firestore();
console.log('✅ 成功連線到 Firebase Firestore 資料庫！');

// --- 2. 初始化 GCS ------------------------
let storage;
if (process.env.GCP_PRIVATE_KEY) {
    // Vercel 雲端環境
    storage = new Storage({
        projectId: process.env.GCP_PROJECT_ID,
        credentials: {
            client_email: process.env.GCP_CLIENT_EMAIL,
            private_key: process.env.GCP_PRIVATE_KEY.replace(/\\n/g, '\n'),
        }
    });
} else {
    // 本機環境
    storage = new Storage({
        keyFilename: './gcp-key.json'
    });
}
const bucket = storage.bucket('my-project-large-arrays');

// --- 3. 輔助函式與 Express 初始化 -----------
// 檢查字串是否包含違禁詞的通用函式
const checkBannedWords = (text) => {
    if (!text) return null;
    const foundWord = BANNED_KEYWORDS.find(keyword => text.includes(keyword));
    return foundWord || null;
};

const app = express();
app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

let otpStore = {};

// 🌟 補上：抓取單一使用者資料 (為了讓妳拿最新頭貼)
app.get('/api/user/:email', async (req, res) => {
    try {
        const userDoc = await db.collection('users').doc(req.params.email).get();
        if (!userDoc.exists) return res.status(404).json({ success: false });
        res.status(200).json({ success: true, user: userDoc.data() });
    } catch (error) {
        res.status(500).json({ success: false });
    }
});

app.get('/api/product/:id', async (req, res) => {
    try {
        const doc = await db.collection('products').doc(req.params.id).get();
        if (!doc.exists) {
            return res.status(404).json({ success: false, message: '找不到商品' });
        }

        const productData = doc.data();

        // 🌟 1. 處理時間格式，轉換為前端看得懂的字串 (解決 NaN/NaN/NaN)
        let formattedDate = null;
        if (productData.createdAt && typeof productData.createdAt.toDate === 'function') {
            formattedDate = productData.createdAt.toDate().toISOString();
        } else if (productData.createdAt) {
            formattedDate = new Date(productData.createdAt).toISOString();
        }

        // 🌟 2. 抓取賣家詳細資訊 (解決賣家資料顯示 0 與沒頭貼的問題)
        let sellerInfo = {
            fullname: productData.sellerEmail ? productData.sellerEmail.split('@')[0] : "未知賣家",
            avatarUrl: "",
            totalProducts: 0,
            ratingRate: 100,
            reviewCount: 0
        };

        if (productData.sellerEmail) {
            // 去 users 資料表抓賣家的名字跟頭貼
            const userDoc = await db.collection('users').doc(productData.sellerEmail).get();
            if (userDoc.exists) {
                const userData = userDoc.data();
                sellerInfo.fullname = userData.fullname || sellerInfo.fullname;
                sellerInfo.avatarUrl = userData.avatarUrl || "";
            }

            // 去 products 資料表算這個賣家總共有幾件商品
            const productsSnapshot = await db.collection('products').where('sellerEmail', '==', productData.sellerEmail).get();
            sellerInfo.totalProducts = productsSnapshot.size;
        }

        res.status(200).json({
            success: true,
            product: {
                id: doc.id,
                ...productData,
                stock: productData.stock || 1,
                createdAt: formattedDate, // 替換為處理過的時間
                sellerInfo // 附加上剛剛抓到的賣家資訊
            }
        });
    } catch (error) {
        console.error('❌ 獲取商品錯誤:', error);
        res.status(500).json({ success: false, message: '伺服器錯誤' });
    }
});

// 🌟 2. 寄送驗證碼
app.post('/api/send-otp', (req, res) => {
    const { email } = req.body;
    const otp = Math.floor(100000 + Math.random() * 900000).toString();
    otpStore[email] = otp;
    console.log(`\n🚨 [測試模式] 驗證碼: ${otp} (目標: ${email})\n`);
    res.status(200).json({ success: true, message: '驗證碼已發送' });
});

// 🌟 3. 比對驗證碼
app.post('/api/verify-otp', (req, res) => {
    const { email, code } = req.body;
    if (otpStore[email] === code) {
        delete otpStore[email];
        res.status(200).json({ success: true, message: '驗證成功！' });
    } else {
        res.status(400).json({ success: false, message: '驗證碼錯誤' });
    }
});

// 🌟 4. 註冊並寫入 Firebase
app.post('/api/register', async (req, res) => {
    try {
        const { fullname, phone, email, password, avatarUrl } = req.body;

        const userRef = db.collection('users').doc(email);
        const doc = await userRef.get();
        if (doc.exists) {
            return res.status(400).json({ success: false, message: '這個信箱已經註冊過囉！' });
        }

        const salt = await bcrypt.genSalt(10);
        const hashedPassword = await bcrypt.hash(password, salt);

        await userRef.set({
            fullname,
            phone,
            email,
            password: hashedPassword,
            avatarUrl,
            role: 'user',
            createdAt: admin.firestore.FieldValue.serverTimestamp()
        });

        console.log(`🎉 Firebase 註冊成功: ${email}`);
        res.status(201).json({ success: true, message: '註冊成功！' });

    } catch (error) {
        console.error('❌ Firebase 寫入錯誤:', error);
        res.status(500).json({ success: false, message: '伺服器錯誤' });
    }
});

// 🌟 5. 登入 API
app.post('/api/login', async (req, res) => {
    try {
        const { email, password } = req.body;

        const userRef = db.collection('users').doc(email);
        const doc = await userRef.get();

        if (!doc.exists) {
            return res.status(400).json({ success: false, message: '找不到這個帳號，請先註冊喔！' });
        }

        const userData = doc.data();
        const isMatch = await bcrypt.compare(password, userData.password);

        if (!isMatch) {
            return res.status(400).json({ success: false, message: '密碼錯誤！' });
        }

        console.log(`🎉 登入成功: ${email} (身分: ${userData.role})`);

        res.status(200).json({
            success: true,
            message: '登入成功！',
            user: {
                email: userData.email,
                fullname: userData.fullname,
                role: userData.role,
                avatarUrl: userData.avatarUrl,
                address: userData.address,
                bio: userData.bio,
                createdAt: userData.createdAt ? userData.createdAt.toDate().toISOString() : new Date().toISOString()
            }
        });

    } catch (error) {
        console.error('❌ 登入發生錯誤:', error);
        res.status(500).json({ success: false, message: '伺服器錯誤' });
    }
});

// 🌟 6. 重設密碼 API
app.post('/api/reset-password', async (req, res) => {
    try {
        const { email, newPassword } = req.body;

        const userRef = db.collection('users').doc(email);
        const doc = await userRef.get();

        if (!doc.exists) {
            return res.status(400).json({ success: false, message: '找不到此信箱，請確認是否輸入正確。' });
        }

        const salt = await bcrypt.genSalt(10);
        const hashedPassword = await bcrypt.hash(newPassword, salt);

        await userRef.update({
            password: hashedPassword
        });

        console.log(`🔑 密碼重設成功: ${email}`);
        res.status(200).json({ success: true, message: '密碼重設成功' });

    } catch (error) {
        console.error('❌ 重設密碼錯誤:', error);
        res.status(500).json({ success: false, message: '伺服器錯誤' });
    }
});

// 🌟 7. 更新個人資料 API
app.post('/api/update-profile', async (req, res) => {
    try {
        const { email, fullname, address, bio, avatarUrl } = req.body;

        const userRef = db.collection('users').doc(email);
        const doc = await userRef.get();

        if (!doc.exists) {
            return res.status(404).json({ success: false, message: '找不到此用戶' });
        }

        await userRef.update({
            fullname,
            address: address || "",
            bio: bio || "",
            avatarUrl: avatarUrl || ""
        });

        console.log(`📝 資料更新成功: ${email}`);
        res.status(200).json({ success: true, message: '更新成功' });

    } catch (error) {
        console.error('❌ 更新資料錯誤:', error);
        res.status(500).json({ success: false, message: '伺服器錯誤' });
    }
});

// 8. 刊登商品 API (支援多規格 variations)
app.post('/api/post-item', async (req, res) => {
    try {
        // 🌟 1. 解構前端傳來的資料 (注意：這裡保留 images 或 array 變數)
        const { title, description, category, condition, price, stock, location, images, sellerEmail, variations, verifiedBadge, tags } = req.body;

        const newProduct = {
            title,
            description,
            category,
            condition,
            price: Number(price),
            stock: Number(stock) || 1,
            location: location || "",
            sellerEmail,
            variations: variations || [],
            verifiedBadge: verifiedBadge || false,
            tags: tags || [],
            status: '上架中',
            views: 0,
            createdAt: admin.firestore.FieldValue.serverTimestamp()
            // 注意：我們故意先不把 images 存進去，等上傳完拿到網址再加
        };

        // ================= 新增：多圖片處理與 GCS 上傳邏輯 =================
        if (images && Array.isArray(images)) {
            try {
                console.log("開始處理圖片陣列...");
                const processedImages = [];

                for (let i = 0; i < images.length; i++) {
                    const img = images[i];

                    // 狀況 A：如果是 base64 字串，代表是剛拍下/選取的新圖片，需要上傳 GCS
                    if (typeof img === 'string' && img.startsWith('data:image')) {
                        const fileName = `products/image_${Date.now()}_${Math.floor(Math.random() * 1000)}.jpg`;
                        const file = bucket.file(fileName);

                        const base64Data = img.replace(/^data:image\/\w+;base64,/, "");
                        const imageBuffer = Buffer.from(base64Data, 'base64');

                        await file.save(imageBuffer, {
                            contentType: 'image/jpeg',
                            resumable: false
                        });

                        const publicUrl = `https://storage.googleapis.com/${bucket.name}/${fileName}`;
                        processedImages.push(publicUrl);
                        console.log(`✅ 第 ${i + 1} 張圖片上傳 GCS 成功:`, publicUrl);
                    }
                    // 狀況 B：如果是已經上傳過的 http 網址 (例如 ImgBB)，直接保留存入
                    else if (typeof img === 'string' && img.startsWith('http')) {
                        processedImages.push(img);
                        console.log(`✅ 第 ${i + 1} 張圖片保留原網址:`, img);
                    }
                }

                // 🌟 最關鍵的一步：將處理好的陣列存回 newProduct.images，這才是前端要的名字！
                newProduct.images = processedImages;

            } catch (uploadError) {
                console.error("❌ 圖片上傳至 GCS 失敗:", uploadError);
                return res.status(500).json({ success: false, message: '圖片處理失敗，請稍後再試' });
            }
        }
        // ===========================================================


        console.log("--- 準備寫入 Firestore 的資料檢查 ---");
        for (const key in newProduct) {
            const size = JSON.stringify(newProduct[key])?.length || 0;
            console.log(`欄位 [${key}] 大小約為: ${size} bytes`);
        }
        console.log("-------------------------------------");

        // 寫入 Firestore (這裡已經沒有肥大的原始圖片資料了，只有安全的網址字串)
        const docRef = await db.collection('products').add(newProduct);
        console.log(`📦 新商品刊登成功: ${newProduct.title} (包含 ${newProduct.variations?.length || 1} 種規格, ${newProduct.tags?.length || 0} 個標籤)`);

        res.status(201).json({
            success: true,
            message: '刊登成功',
            productId: docRef.id,
            imageUrl: newProduct.imageUrl
        });

    } catch (error) {
        console.error('❌ 刊登商品錯誤:', error);
        res.status(500).json({ success: false, message: '伺服器錯誤' });
    }
});

// 🌟 AI 智慧定價爬蟲 API (使用 SerpApi)
app.post('/api/suggest-price', async (req, res) => {
    try {
        const { keyword, condition } = req.body;

        if (!keyword) {
            return res.status(400).json({ success: false, message: '請提供商品關鍵字' });
        }

        console.log(`🔍 正在爬取 [${keyword}] 的市場價格...`);

        // 準備 SerpApi 的請求網址 (設定搜尋台灣區 Google Shopping)
        const serpApiKey = process.env.SERPAPI_KEY;
        const url = `https://serpapi.com/search.json?engine=google_shopping&q=${encodeURIComponent(keyword)}&hl=zh-tw&gl=tw&api_key=${serpApiKey}`;

        const response = await axios.get(url);
        const results = response.data.shopping_results;

        // ...前面的程式碼保留 (SerpApi 請求部分)

        if (!results || results.length === 0) {
            return res.json({ success: false, message: '找不到相關商品價格，請手動定價。' });
        }

        // 🌟 優化邏輯：抓取前 20 筆資料，並收集所有有效價格
        let validPrices = [];

        results.slice(0, 20).forEach(item => {
            let priceNum = item.extracted_price;

            if (!priceNum && item.price) {
                const match = String(item.price).replace(/,/g, '').match(/\d+(\.\d+)?/);
                if (match) {
                    priceNum = parseFloat(match[0]);
                }
            }

            // 初步防呆：剔除小於 10 元 (防 1 元賣場) 與大於 100 萬的極端值
            if (priceNum && priceNum > 10 && priceNum < 1000000) {
                validPrices.push(priceNum);
            }
        });

        if (validPrices.length === 0) {
            return res.json({ success: false, message: '無法解析有效的市價，請手動定價。' });
        }

        // 🌟 統計學防呆：價格由低到高排序
        validPrices.sort((a, b) => a - b);

        // 如果蒐集到的價格大於等於 5 筆，啟用「去頭去尾平均法」
        if (validPrices.length >= 5) {
            // 計算要去掉的數量 (前後各砍 20%)
            const trimCount = Math.floor(validPrices.length * 0.2);
            // 裁切陣列，只保留中間最合理的價格帶
            validPrices = validPrices.slice(trimCount, validPrices.length - trimCount);
        }

        // 計算最終平均值
        const totalPrice = validPrices.reduce((sum, price) => sum + price, 0);
        const avgMarketPrice = Math.round(totalPrice / validPrices.length);

        // ...後面的程式碼保留 (計算二手折數與 res.json 回傳)

        // 根據商品狀況計算建議二手價 (可依照你們平台的策略自由修改數字)
        let discount = 0.7; // 預設打 7 折

        if (condition === 'new') discount = 0.95;       // 全新：打 95 折 (二手賣全新通常還是得稍微便宜點)
        if (condition === 'like-new') discount = 0.85;  // 近全新：打 85 折
        if (condition === 'excellent') discount = 0.75; // 極佳：打 75 折
        if (condition === 'good') discount = 0.6;       // 良好：打 6 折
        if (condition === 'fair') discount = 0.4;       // 尚可：打 4 折

        const suggestedPrice = Math.round(avgMarketPrice * discount);

        console.log(`✅ 計算完成！市價約 ${avgMarketPrice}，建議售價 ${suggestedPrice}`);

        res.json({
            success: true,
            marketPrice: avgMarketPrice,
            suggestedPrice: suggestedPrice,
            topResults: results.slice(0, 3).map(r => ({
                title: r.title,
                price: r.price,
                link: r.link
            }))
        });

    } catch (error) {
        console.error('❌ 爬蟲 API 錯誤:', error.message);
        res.status(500).json({ success: false, message: '爬蟲伺服器錯誤' });
    }
});
// 🌟 9. 撈取特定使用者的所有商品 (修復日期與價格報錯問題)
app.get('/api/user-products/:email', async (req, res) => {
    try {
        const userEmail = req.params.email;
        const snapshot = await db.collection('products').where('sellerEmail', '==', userEmail).get();

        let products = [];
        snapshot.forEach(doc => {
            const data = doc.data();

            // 🌟 1. 安全處理時間格式 (跟剛剛商品詳情頁一樣的防呆處理)
            let formattedDate = "1970-01-01T00:00:00.000Z";
            if (data.createdAt && typeof data.createdAt.toDate === 'function') {
                formattedDate = data.createdAt.toDate().toISOString();
            } else if (data.createdAt) {
                formattedDate = new Date(data.createdAt).toISOString();
            }

            // 🌟 2. 確保價格是數字才轉換，避免 toLocaleString 報錯
            const safePrice = Number(data.price) || 0;

            products.push({
                id: doc.id,
                title: data.title,
                price: `NT$${safePrice.toLocaleString()}`,
                image: data.images && data.images.length > 0 ? data.images[0] : "",
                status: data.status || '上架中',
                stock: data.stock || 1,
                views: data.views || 0,
                createdAt: formattedDate
            });
        });

        // 照時間排序：最新的在前
        products.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

        res.status(200).json({ success: true, products });

    } catch (error) {
        console.error('❌ 撈取賣家商品錯誤:', error);
        res.status(500).json({ success: false, message: '伺服器錯誤' });
    }
});
// 🌟 10. 獲取特定賣家的商品
app.get('/api/products/seller/:email', async (req, res) => {
    try {
        const { email } = req.params;
        const snapshot = await db.collection('products')
            .where('sellerEmail', '==', email)
            .get();

        const products = snapshot.docs.map(doc => {
            const data = doc.data();
            return {
                id: doc.id,
                ...data,
                // 確保就算沒有 status 欄位，也會預設為上架中
                status: data.status || '上架中'
            };
        });

        // 照時間排序：最新的在前
        products.sort((a, b) => {
            const dateA = a.createdAt?.seconds || 0;
            const dateB = b.createdAt?.seconds || 0;
            return dateB - dateA;
        });

        res.status(200).json({ success: true, products });
    } catch (error) {
        console.error('❌ 獲取賣家商品失敗:', error);
        res.status(500).json({ success: false, message: '伺服器錯誤' });
    }
});
// 🌟 11. 更新商品資訊 (編輯後存檔用，支援多規格)
app.put('/api/product/:id', async (req, res) => {
    try {
        const productId = req.params.id;
        const { title, description, category, condition, price, stock, images, variations, tags } = req.body;

        // 1. 處理圖片陣列：如果是 Base64 就上傳到 GCS 換成公開網址
        const processedImages = [];
        if (images && Array.isArray(images)) {
            for (let i = 0; i < images.length; i++) {
                const img = images[i];
                if (typeof img === 'string' && img.startsWith('data:image')) {
                    const fileName = `products/image_${Date.now()}_${Math.floor(Math.random() * 1000)}.jpg`;
                    const file = bucket.file(fileName);

                    const base64Data = img.replace(/^data:image\/\w+;base64,/, "");
                    const imageBuffer = Buffer.from(base64Data, 'base64');

                    await file.save(imageBuffer, { contentType: 'image/jpeg', resumable: false });
                    processedImages.push(`https://storage.googleapis.com/${bucket.name}/${fileName}`);
                } else if (typeof img === 'string' && img.startsWith('http')) {
                    processedImages.push(img); // 已經是網址就直接保留
                }
            }
        }

        // 2. 準備要更新的資料物件
        const updateData = {
            title,
            description,
            category,
            condition,
            price: Number(price),
            stock: Number(stock) || 1,
            images: processedImages, // 存入處理好的 GCS 網址陣列
            variations: variations || [],
            tags: tags || []
        };

        // 3. 執行 Firestore 更新
        await db.collection('products').doc(productId).update(updateData);

        res.json({ success: true, message: '商品更新成功' });
    } catch (error) {
        console.error('❌ 更新商品錯誤:', error);
        res.status(500).json({ success: false, message: '伺服器錯誤' });
    }
});

// 🌟 12. 獲取使用者賣場統計資訊 (新增 address 與 bio，並加上日期防呆)
app.get('/api/user-stats/:email', async (req, res) => {
    try {
        const email = req.params.email;
        const userRef = db.collection('users').doc(email);
        const userDoc = await userRef.get();

        let userInfo = {
            fullname: email.split('@')[0],
            avatarUrl: "",
            createdAt: null,
            address: "", // 新增所在地
            bio: ""      // 新增自我介紹
        };

        if (userDoc.exists) {
            const data = userDoc.data();
            userInfo.fullname = data.fullname || userInfo.fullname;
            userInfo.avatarUrl = data.avatarUrl || "";
            userInfo.address = data.address || "";
            userInfo.bio = data.bio || "";

            // 安全處理日期
            if (data.createdAt && typeof data.createdAt.toDate === 'function') {
                userInfo.createdAt = data.createdAt.toDate().toISOString();
            } else if (data.createdAt) {
                userInfo.createdAt = new Date(data.createdAt).toISOString();
            }
        }

        const productsSnapshot = await db.collection('products').where('sellerEmail', '==', email).get();
        const totalProducts = productsSnapshot.size;

        const stats = {
            totalProducts,
            soldCount: 0,
            ratingRate: 100,
            reviewCount: 0
        };

        res.status(200).json({ success: true, stats, userInfo });
    } catch (error) {
        console.error('❌ 獲取賣家資料錯誤:', error);
        res.status(500).json({ success: false, message: '伺服器錯誤' });
    }
});

// 🌟 13. 首頁或搜尋獲取所有商品 (支援分類、搜尋與排序)
app.get('/api/products', async (req, res) => {
    try {
        const { search, category, sort } = req.query;
        let query = db.collection('products');

        if (category && category !== 'all') {
            query = query.where('category', '==', category);
        }

        const snapshot = await query.get();
        let products = snapshot.docs.map(doc => {
            const data = doc.data();
            let formattedDate = "1970-01-01T00:00:00.000Z";
            if (data.createdAt && typeof data.createdAt.toDate === 'function') {
                formattedDate = data.createdAt.toDate().toISOString();
            } else if (data.createdAt) {
                formattedDate = new Date(data.createdAt).toISOString();
            }
            return {
                id: doc.id,
                ...data,
                stock: data.stock || 1,
                createdAt: formattedDate
            };
        });

        // 2. 關鍵字搜尋過濾 (支援空格多關鍵字)
        if (search) {
            const searchTerms = search.toLowerCase().split(/\s+/).filter(term => term.length > 0);
            products = products.filter(p => {
                return searchTerms.every(term => {
                    const matchTitle = p.title && p.title.toLowerCase().includes(term);
                    const matchDesc = p.description && p.description.toLowerCase().includes(term);
                    const matchTags = p.tags && p.tags.some(tag => tag.toLowerCase().includes(term));
                    return matchTitle || matchDesc || matchTags;
                });
            });
        }

        // 3. 排序邏輯
        if (sort === 'price-low') {
            products.sort((a, b) => Number(a.price) - Number(b.price));
        } else if (sort === 'price-high') {
            products.sort((a, b) => Number(b.price) - Number(a.price));
        } else {
            products.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
        }

        res.status(200).json({ success: true, products });
    } catch (error) {
        console.error('❌ 獲取商品失敗:', error);
        res.status(500).json({ success: false, message: '伺服器錯誤' });
    }
});

// 🌟 14. 更新商品狀態 (上下架切換)
app.put('/api/product/:id/status', async (req, res) => {
    try {
        const { status } = req.body;
        await db.collection('products').doc(req.params.id).update({
            status: status,
            updatedAt: admin.firestore.FieldValue.serverTimestamp()
        });
        console.log(`🔄 商品狀態更新: ${req.params.id} -> ${status}`);
        res.status(200).json({ success: true, message: `商品已${status}` });
    } catch (error) {
        console.error('❌ 更新狀態錯誤:', error);
        res.status(500).json({ success: false, message: '伺服器錯誤' });
    }
});

// 🌟 15. 刪除商品 (永久刪除)
app.delete('/api/product/:id', async (req, res) => {
    try {
        await db.collection('products').doc(req.params.id).delete();
        console.log(`🗑️ 商品永久刪除成功: (ID: ${req.params.id})`);
        res.status(200).json({ success: true, message: '商品已刪除' });
    } catch (error) {
        console.error('❌ 刪除商品錯誤:', error);
        res.status(500).json({ success: false, message: '伺服器錯誤' });
    }
});
// 🌟 16. 切換收藏狀態 (如果已收藏則取消，未收藏則新增)
app.post('/api/favorites/toggle', async (req, res) => {
    try {
        const { email, productId } = req.body;
        const favId = `${email}_${productId}`; // 建立唯一的收藏 ID
        const favRef = db.collection('favorites').doc(favId);
        const doc = await favRef.get();

        if (doc.exists) {
            await favRef.delete();
            res.status(200).json({ success: true, isFavorite: false, message: '已取消收藏' });
        } else {
            await favRef.set({
                userEmail: email,
                productId: productId,
                createdAt: admin.firestore.FieldValue.serverTimestamp()
            });
            res.status(200).json({ success: true, isFavorite: true, message: '已加入收藏' });
        }
    } catch (error) {
        console.error('❌ 收藏切換錯誤:', error);
        res.status(500).json({ success: false, message: '伺服器錯誤' });
    }
});

// 🌟 17. 撈取使用者的所有收藏商品詳細資料
app.get('/api/favorites/:email', async (req, res) => {
    try {
        const userEmail = req.params.email;
        // 先找收藏關聯表
        const favSnapshot = await db.collection('favorites').where('userEmail', '==', userEmail).get();

        if (favSnapshot.empty) {
            return res.status(200).json({ success: true, favorites: [] });
        }

        const productIds = favSnapshot.docs.map(doc => doc.data().productId);

        // 根據商品 ID 陣列去撈取真正的商品資料
        const products = [];
        for (const id of productIds) {
            const productDoc = await db.collection('products').doc(id).get();
            if (productDoc.exists) {
                const data = productDoc.data();
                products.push({
                    id: productDoc.id,
                    ...data,
                    price: `NT$${data.price.toLocaleString()}`,
                    image: data.images?.[0] || ""
                });
            }
        }

        res.status(200).json({ success: true, favorites: products });
    } catch (error) {
        console.error('❌ 獲取收藏錯誤:', error);
        res.status(500).json({ success: false, message: '伺服器錯誤' });
    }
});

// 🌟 18. 檢查單一商品是否被特定使用者收藏
app.get('/api/favorites/check', async (req, res) => {
    const { email, productId } = req.query;
    if (!email || !productId) return res.json({ isFavorite: false });

    const favId = `${email}_${productId}`;
    const doc = await db.collection('favorites').doc(favId).get();
    res.json({ isFavorite: doc.exists });
});
// 🌟 19. 加入/更新購物車 (支援多規格辨識)
app.post('/api/cart/add', async (req, res) => {
    try {
        const { email, productId, quantity, variationName = "單一款式" } = req.body;

        // 🌟 核心魔法：用「信箱 + 商品ID + 款式名稱」當作購物車的獨一無二 ID
        // 這樣買家買 A 款跟 B 款，在購物車裡就會是兩筆獨立的項目！
        const cartId = `${email}_${productId}_${variationName}`;
        const cartRef = db.collection('cart').doc(cartId);
        const doc = await cartRef.get();

        if (doc.exists) {
            const currentQuantity = doc.data().quantity;
            const newQuantity = currentQuantity + quantity;
            if (newQuantity <= 0) {
                await cartRef.delete();
            } else {
                await cartRef.update({ quantity: newQuantity });
            }
        } else {
            if (quantity > 0) {
                await cartRef.set({
                    email,
                    productId,
                    variationName, // 🌟 把款式名稱存起來
                    quantity,
                    addedAt: admin.firestore.FieldValue.serverTimestamp()
                });
            }
        }
        res.status(200).json({ success: true, message: '購物車已更新' });
    } catch (error) {
        console.error('❌ 更新購物車錯誤:', error);
        res.status(500).json({ success: false, message: '伺服器錯誤' });
    }
});

// 🌟 20. 撈取使用者的購物車清單 (支援抓出對應款式的價格與庫存)
app.get('/api/cart/:email', async (req, res) => {
    try {
        const { email } = req.params;
        const cartSnapshot = await db.collection('cart').where('email', '==', email).get();

        const cartItems = [];
        for (const doc of cartSnapshot.docs) {
            const cartData = doc.data();
            const productDoc = await db.collection('products').doc(cartData.productId).get();

            if (productDoc.exists) {
                const p = productDoc.data();
                const variationName = cartData.variationName || "單一款式";

                let itemPrice = p.price;
                let itemStock = p.stock || 1;

                if (p.variations && p.variations.length > 0) {
                    const matchedVariation = p.variations.find(v => v.name === variationName);
                    if (matchedVariation) {
                        itemPrice = matchedVariation.price;
                        itemStock = matchedVariation.stock;
                    }
                }

                cartItems.push({
                    cartId: doc.id,
                    productId: productDoc.id,
                    variationName: variationName,
                    title: p.title, // 🌟 改回純淨的原始標題，不再加括號
                    price: itemPrice,
                    image: p.images?.[0] || "",
                    quantity: cartData.quantity,
                    seller: p.sellerEmail ? p.sellerEmail.split('@')[0] : "未知賣家",
                    stock: itemStock,
                    status: p.status || '上架中'
                });
            }
        }

        res.status(200).json({ success: true, cart: cartItems });
    } catch (error) {
        console.error('❌ 讀取購物車錯誤:', error);
        res.status(500).json({ success: false, message: '伺服器錯誤' });
    }
});

// 🌟 21. 從購物車移除商品
app.delete('/api/cart/:cartId', async (req, res) => {
    try {
        await db.collection('cart').doc(req.params.cartId).delete();
        res.status(200).json({ success: true, message: '已從購物車移除' });
    } catch (error) {
        res.status(500).json({ success: false, message: '移除失敗' });
    }
});

app.post('/api/products/:id/view', async (req, res) => {
    try {
        const productId = req.params.id;
        await db.collection('products').doc(productId).update({
            views: admin.firestore.FieldValue.increment(1)
        });

        res.json({ success: true, message: '瀏覽次數已成功 +1' });
    } catch (error) {
        console.error(error);
        res.status(500).json({ success: false, message: '伺服器錯誤' });
    }
});

// 🌟 新增：Gemini API 設定 (Key 請從環境變數讀取，安全第一)
// 修改後的寫法
const visionGenAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
// 請確保這行長這樣（不要有 -latest）：
const model = visionGenAI.getGenerativeModel({ model: "gemini-flash-latest" }); app.post('/api/ai-analyze-image', async (req, res) => {
    try {
        const { imageBase64 } = req.body; // 接收前端傳來的圖片 Base64 字串

        if (!imageBase64) {
            return res.status(400).json({ success: false, message: '請提供圖片資料' });
        }

        // 1. 初始化 Gemini Pro Vision 模型
        const model = visionGenAI.getGenerativeModel({ model: "gemini-flash-latest" });        // 2. 🌟 撰寫精準咒語 (Prompt) - 讓 AI 直接回傳乾淨的 JSON 格式，方便程式解析
        const prompt = `你是二手市集的智慧上傳助手。請分析這張圖片中的商品。

            請僅回傳一個 JSON 格式的內容，不要包含任何 \`\`\`json 文字。JSON 結構如下：
            {
            "title": "（產生一個吸引人的 20 字內商品名稱）",
            "category": "（請精準判斷並從以下分類選一個：electronics, furniture, fashion, sports, books, toys, idol, other）",
            "condition": "（根據外觀精準判斷狀況，選一個：like-new, excellent, good, fair）",
            "description": "（產生一段 150 字內的行銷文案，包含 Emoji，介紹商品外觀狀況與優點）",
            }`;

        // 3. 準備圖片資料格式
        const imagePart = {
            inlineData: {
                data: imageBase64.split(",")[1], // 移除 base64 開頭的 "data:image/png;base64," 等字串
                mimeType: imageBase64.split(",")[0].split(":")[1].split(";")[0] // 自動偵測 mimeType
            },
        };

        // 4. 🔥 發送給 Gemini 進行真實辨識！
        const result = await model.generateContent([prompt, imagePart]);
        const response = await result.response;
        let text = response.text();

        // 5. 🌟 核心清理： Gemini 有時候會雞婆加上 \`\`\`json ... \`\`\`，我們要把它清理掉才能解析
        if (text.includes("```json")) {
            text = text.replace(/```json/g, "").replace(/```/g, "").trim();
        } else if (text.includes("```")) {
            text = text.replace(/```/g, "").trim();
        }

        // 6. 解析 JSON 資料
        const aiData = JSON.parse(text);

        // 7. 回傳給前端
        res.json({ success: true, data: aiData });

    } catch (error) {
        console.error("Gemini 辨識失敗:", error);
        // 如果 JSON 解析失敗，通常是 Prompt 寫得不夠好，回傳錯誤讓前端處理
        res.status(500).json({ success: false, message: 'AI 辨識失敗，請再試一次或手動填寫。' });
    }
});

// 🌟 22. 結帳與建立訂單 API (扣除庫存、清空對應購物車、更新商品狀態)
app.post('/api/checkout', async (req, res) => {
    const { email, items, receiver, paymentMethod, deliveryMethod, totalAmount } = req.body;

    try {
        // 1. 建立訂單紀錄 (存入 'orders' 集合)
        const orderRef = db.collection('orders').doc(); // 讓 Firebase 自動產生隨機訂單 ID
        const newOrder = {
            orderId: orderRef.id,
            email,
            items,
            receiver,
            paymentMethod,
            deliveryMethod,
            totalAmount,
            status: '已完成', // 可以依需求改為 '待出貨' 或 '處理中'
            createdAt: admin.firestore.FieldValue.serverTimestamp()
        };
        await orderRef.set(newOrder);

        // 2. 處理商品庫存、狀態與購物車
        for (const item of items) {

            // 👉 A. 處理商品庫存與下架邏輯
            // 注意：前端傳來的是 item.id，對應到產品的 doc.id
            const productRef = db.collection('products').doc(item.id);
            const productDoc = await productRef.get();

            if (productDoc.exists) {
                const productData = productDoc.data();
                let updatedVariations = productData.variations || [];
                let newTotalStock = productData.stock || 0;

                // 判斷是否為多規格商品
                if (item.variationName && item.variationName !== "單一款式" && updatedVariations.length > 0) {
                    // 扣除特定規格的庫存
                    updatedVariations = updatedVariations.map(v => {
                        if (v.name === item.variationName) {
                            return { ...v, stock: Math.max(0, v.stock - item.quantity) };
                        }
                        return v;
                    });
                    // 重新計算這項商品的總庫存
                    newTotalStock = updatedVariations.reduce((sum, v) => sum + v.stock, 0);
                } else {
                    // 單一款式，直接扣總庫存
                    newTotalStock = Math.max(0, newTotalStock - item.quantity);
                }

                // 判斷是否需要下架 (如果總庫存歸零)
                const newStatus = newTotalStock <= 0 ? '已下架' : productData.status;

                // 寫回資料庫
                await productRef.update({
                    stock: newTotalStock,
                    variations: updatedVariations,
                    status: newStatus,
                    updatedAt: admin.firestore.FieldValue.serverTimestamp()
                });
            }

            // 👉 B. 從購物車中移除該商品
            // 無論是從「購物車」還是「直接購買」過來，我們都透過唯一的 cartId 規則來清除它
            const cartIdToDelete = item.cartId || `${email}_${item.id}_${item.variationName || "單一款式"}`;
            await db.collection('cart').doc(cartIdToDelete).delete();
        }

        console.log(`💰 結帳成功: 訂單 ${orderRef.id} (買家: ${email})`);
        res.status(200).json({ success: true, message: '結帳成功，訂單已建立' });

    } catch (error) {
        console.error('❌ 結帳發生錯誤:', error);
        res.status(500).json({ success: false, message: '伺服器結帳錯誤' });
    }
});

// 🌟 23. 獲取特定買家的所有購買紀錄
app.get('/api/orders/buyer/:email', async (req, res) => {
    try {
        const { email } = req.params;
        // 去 orders 資料表尋找 email 符合的訂單
        const snapshot = await db.collection('orders').where('email', '==', email).get();

        const orders = snapshot.docs.map(doc => {
            const data = doc.data();

            // 安全處理日期格式
            let formattedDate = "剛剛";
            if (data.createdAt && typeof data.createdAt.toDate === 'function') {
                formattedDate = data.createdAt.toDate().toISOString();
            } else if (data.createdAt) {
                formattedDate = new Date(data.createdAt).toISOString();
            }

            return {
                id: doc.id,
                ...data,
                date: formattedDate // 為了配合前端的顯示
            };
        });

        // 在伺服器端依時間排序：最新的訂單排在最前面
        orders.sort((a, b) => new Date(b.date) - new Date(a.date));

        res.status(200).json({ success: true, orders });
    } catch (error) {
        console.error('❌ 獲取購買紀錄失敗:', error);
        res.status(500).json({ success: false, message: '伺服器錯誤' });
    }
});
// 🌟 24. 獲取特定賣家被購買的訂單 (我賣出的)
app.get('/api/orders/seller/:email', async (req, res) => {
    try {
        const { email } = req.params;

        // 1. 先查出這個賣家的「顯示名稱」 (因為前端下單時，seller 存的通常是名字)
        const userDoc = await db.collection('users').doc(email).get();
        let sellerName = email.split('@')[0]; // 預設用信箱前綴
        if (userDoc.exists && userDoc.data().fullname) {
            sellerName = userDoc.data().fullname;
        }

        // 2. 撈出所有訂單來過濾 (尋找 items 陣列中，seller 符合該賣家名稱的訂單)
        const snapshot = await db.collection('orders').get();
        let sellerOrders = [];

        snapshot.forEach(doc => {
            const data = doc.data();

            // 檢查這筆訂單的商品清單中，有沒有屬於這個賣家的商品
            const hasMyItem = data.items && data.items.some(item =>
                item.seller === sellerName || item.seller === email.split('@')[0]
            );

            if (hasMyItem) {
                // 安全處理日期格式
                let formattedDate = "剛剛";
                if (data.createdAt && typeof data.createdAt.toDate === 'function') {
                    formattedDate = data.createdAt.toDate().toISOString();
                } else if (data.createdAt) {
                    formattedDate = new Date(data.createdAt).toISOString();
                }

                sellerOrders.push({
                    id: doc.id,
                    ...data,
                    date: formattedDate
                });
            }
        });

        // 依時間排序：最新的訂單排在最前面
        sellerOrders.sort((a, b) => new Date(b.date) - new Date(a.date));

        res.status(200).json({ success: true, orders: sellerOrders });
    } catch (error) {
        console.error('❌ 獲取賣出紀錄失敗:', error);
        res.status(500).json({ success: false, message: '伺服器錯誤' });
    }
});

// 在 server/index.js 加入這段

app.post('/api/recognize-image', async (req, res) => {
    try {
        const { imageUrl } = req.body;
        if (!imageUrl) return res.status(400).json({ success: false, message: '請提供圖片網址' });

        console.log(`🔍 正在使用 Gemini AI 分析圖片: ${imageUrl}`);

        // 1. 將網路圖片下載並轉成 Base64 格式
        const imageResp = await axios.get(imageUrl, { responseType: 'arraybuffer' });
        const base64Image = Buffer.from(imageResp.data, 'binary').toString('base64');

        // 2. 初始化 Gemini (修正變數名稱一致為 genAI)
        const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
        const model = genAI.getGenerativeModel({ model: "gemini-3.5-flash" });

        // 3. 設定擴充關鍵字的 Prompt (優化版：自動過濾累贅字)
        const prompt = `你是一個二手拍賣平台的搜尋助理。請辨識這張圖片中的物品，並回傳一組「最容易被搜尋到的組合關鍵字」。
        規則：
        1. 格式必須是：「大分類或品牌 具體核心物品名稱」。
        2. 兩個詞之間用一個半形空格隔開。
        3. 總字數限制在 10 個字以內。
        4. 【重要】請自動去除「書」、「娃娃」、「衣服」等過於氾濫的後綴字，只保留核心關鍵字。
        5. 絕對不要包含任何標點符號或其他解釋。
        範例：
        - 看到帕恰狗娃娃，回傳：「三麗鷗 帕恰狗」
        - 看到多益聽力參考書，回傳：「多益 聽力」
        - 看到 iPhone 15，回傳：「Apple iPhone15」`;

        // 4. 呼叫模型
        const result = await model.generateContent([
            prompt,
            {
                inlineData: {
                    data: base64Image,
                    mimeType: "image/jpeg"
                }
            }
        ]);

        const keyword = result.response.text().trim();

        if (keyword) {
            console.log(`✅ AI 辨識結果: ${keyword}`);
            res.json({ success: true, keyword: keyword });
        } else {
            res.json({ success: false, message: "無法辨識圖片內容" });
        }

    } catch (error) {
        console.error('❌ AI 圖片辨識失敗:', error.message);
        res.status(500).json({ success: false, message: '辨識伺服器異常' });
    }
});

// ── 🌟 26. AI 多視角實拍防詐騙驗證 API ──
app.post('/api/verify-images', async (req, res) => {
    const { images } = req.body;

    if (!images || images.length < 2) {
        return res.json({ success: false, isPass: false, reason: '至少需上傳兩張圖片' });
    }



    try {
        console.log("📥 開始驗證圖片網址:", images);
        
        if (!process.env.GEMINI_API_KEY) {
            throw new Error("後端找不到 GEMINI_API_KEY");
        }

        const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
        // 確保使用 3.8 版本
        const model = genAI.getGenerativeModel({ model: "gemini-3.8-flash" });

        // 1. 嘗試下載圖片，並強制設定 MIME 格式防呆
        const imageParts = await Promise.all(images.map(async (url) => {
            try {
                const response = await axios.get(url, { responseType: 'arraybuffer' });
                
                let mime = response.headers['content-type'];
                if (!mime || !mime.startsWith('image/')) {
                    mime = 'image/jpeg'; // 強制防呆設定為圖片格式
                }

                return {
                    inlineData: {
                        data: Buffer.from(response.data, 'binary').toString('base64'),
                        mimeType: mime
                    }
                };
            } catch (downloadErr) {
                console.error("❌ 圖片下載失敗:", url);
                throw new Error("無法讀取 ImgBB 上的圖片");
            }
        }));

        // 🌟 新增：讓前端呼叫以生成 AI 標籤的 API
app.post('/api/generate-tags', async (req, res) => {
    try {
        const { title } = req.body;
        if (!title) return res.status(400).json({ success: false, message: '請提供商品標題' });

        // 使用較不易塞車的 lite 模型
        const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
        const model = genAI.getGenerativeModel({ model: "gemini-3.5-flash-lite" });

        const prompt = `你是一個電商 SEO 專家。賣家準備上架商品，標題為：「${title}」。
        請聯想 5 個買家可能會用來搜尋這個商品的「同義詞、所屬品牌或隱藏關鍵字」。
        規則：請「只」回傳一個 JSON 格式的字串陣列，絕對不要包含任何 markdown 標記、\`\`\`json 標籤或其他文字。
        範例：["三麗鷗", "Sanrio", "玩偶", "公仔", "周邊"]`;

        const result = await model.generateContent(prompt);
        const responseText = result.response.text().trim();
        const cleanJson = responseText.replace(/```json/g, '').replace(/```/g, '');
        const tags = JSON.parse(cleanJson);

        res.json({ success: true, tags });
    } catch (error) {
        console.error('❌ AI 標籤生成失敗:', error);
        res.status(500).json({ success: false, message: '標籤生成失敗，請稍後再試' });
    }
});

        // 2. 設定給 AI 審查員的嚴格指令
        const prompt = `你是一個二手拍賣平台的「防詐騙影像審查專家」。請比對使用者上傳的這 ${images.length} 張照片。
        請嚴格分類這幾張照片的狀況，並回傳純 JSON 格式（不要包含任何 Markdown 標記）：
        
        【審查規則與指定回覆】
        1. 檢查是否為同一個商品：如果照片中明顯是「不同的物品（例如一張是衣服、一張是鞋子）」，isPass 請設為 false，並且 reason 必須一字不漏填寫：「這是不同商品不可上傳」。
        2. 檢查是否為不同視角：如果是同一個商品，但根本是同一張圖片重複上傳、稍微裁切、或套濾鏡，isPass 請設為 false，並且 reason 請填寫：「圖片視角高度重複，請拍攝不同角度的照片」。
        3. 驗證通過：如果是同一個真實商品，且有拍出不同的視角或細節，isPass 設為 true，reason 填寫：「驗證成功」。

        輸出格式：
        {
          "isPass": true 或 false,
          "reason": "依照上方規則填寫的理由"
        }`;

        console.log("🚀 準備呼叫 Gemini 進行視覺比對...");
        const result = await model.generateContent([prompt, ...imageParts]);
        const text = result.response.text().replace(/```json/g, '').replace(/```/g, '').trim();
        const aiParsed = JSON.parse(text);

        console.log(`📸 實拍驗證結果: ${aiParsed.isPass ? '✅ 通過' : '❌ 失敗 (' + aiParsed.reason + ')'}`);
        res.json({ success: true, isPass: aiParsed.isPass, reason: aiParsed.reason });

    } catch (error) {
        const errorString = String(error.message || error);
        console.error("💥 AI 圖片驗證發生錯誤:", errorString);
        
        // 塞車與額度用盡的阻擋機制
        if (errorString.includes('503') || errorString.includes('429')) {
            console.log("⚠️ AI 伺服器塞車中，阻擋上傳並提示使用者");
            return res.json({ 
                success: true, 
                isPass: false, 
                reason: "AI 伺服器目前忙碌中，系統暫時無法上傳圖片，請稍後再試。" 
            });
        }

        res.json({ success: false, isPass: false, reason: `系統驗證異常: ${errorString}` });
    }
});

// 在 server/index.js 中加入以下路由：

app.get('/api/seller/dashboard', async (req, res) => {
    try {
        const sellerEmail = req.query.sellerEmail;

        if (!sellerEmail) {
            return res.status(400).json({ success: false, message: "缺少賣家 Email" });
        }

        // TODO: 未來這裡要替換成從資料庫 (如 Firebase 或 SQL) 撈取真實的銷售與流量數據
        // 目前先回傳測試用的數據結構，確保前端能成功接到並渲染
        res.json({
            success: true,
            totalSales: 31700,
            salesGrowth: 12.5,
            conversionRate: 4.8,
            conversionGrowth: 1.1,
            weeklyData: [
                { name: "週一", views: 120, sales: 1500 },
                { name: "週二", views: 200, sales: 3200 },
                { name: "週三", views: 150, sales: 800 },
                { name: "週四", views: 280, sales: 4500 },
                { name: "週五", views: 350, sales: 6000 },
                { name: "週六", views: 420, sales: 8500 },
                { name: "週日", views: 380, sales: 7200 }
            ]
        });
    } catch (error) {
        console.error("獲取賣家儀表板數據失敗:", error);
        res.status(500).json({ success: false, message: "伺服器錯誤" });
    }
});

app.post('/api/products', async (req, res) => {
    try {
        const { title, description, price, sellerEmail } = req.body;

        // 1. 檢查標題是否包含違禁字
        const bannedInTitle = checkBannedWords(title);
        if (bannedInTitle) {
            return res.status(400).json({
                success: false,
                message: `商品名稱包含違禁關鍵字：「${bannedInTitle}」，請修改後再試。`
            });
        }

        // 2. 檢查描述是否包含違禁字
        const bannedInDesc = checkBannedWords(description);
        if (bannedInDesc) {
            return res.status(400).json({
                success: false,
                message: `商品描述包含違禁關鍵字：「${bannedInDesc}」，請修改後再試。`
            });
        }

        // 通過關鍵字檢查，繼續原本的資料庫寫入或 AI 圖片審查邏輯...
        // ...

    } catch (error) {
        console.error("刊登失敗:", error);
        res.status(500).json({ success: false, message: "伺服器錯誤" });
    }
});
// ── 伺服器監聽 ──
/*
const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
    console.log(`🚀 伺服器運行在 http://localhost:${PORT}`);
});
*/

// ── 🌟 27. AI 購物小幫手對話搜尋 API ──
app.post('/api/chat-search', async (req, res) => {
    try {
        const { message } = req.body;
        if (!message || !message.trim()) {
            return res.status(400).json({ success: false, message: '請輸入想找的商品需求' });
        }

        // 1. 請 Gemini 解析買家的一句話，轉成結構化搜尋條件
        const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
        const chatModel = genAI.getGenerativeModel({
            model: "gemini-flash-latest",
            generationConfig: { responseMimeType: "application/json" }
        });
        const prompt = `你是二手拍賣平台「物遇 WUYU」的親切購物小幫手。
買家說：「${message}」

請分析買家的需求，並「只」回傳一個純 JSON 物件（不要有任何 \`\`\`json 標記或多餘文字），格式如下：
{
  "keyword": "提取最核心的具體商品關鍵字 (例如：耳機、後背包、多益、恐龍書)。若買家只提到大分類（如：書、二手書、參考書、衣服、玩具），請填到 category 並將 keyword 留空字串 \"\"",
  "category": "若符合以下分類請選一個，不符合或沒提到就留空字串 \"\"：electronics, furniture, fashion, sports, books, toys, idol, other",
  "maxPrice": 數字或 null（例如買家說 500 元以下就填 500，沒提到就填 null）,
  "minPrice": 數字或 null（沒提到就填 null）,
  "condition": "若買家提到新舊程度請選一個，沒提到就留空字串 \"\"：new, like-new, excellent, good, fair",
  "verifiedOnly": true 或 false（若買家提到「實拍」、「認證」、「安全」、「防詐」就設為 true，否則 false）,
  "replyText": "用親切簡短的繁體中文回覆買家（30字內），說明正為他挑選什麼商品"
}`;

        const aiResult = await chatModel.generateContent(prompt);
        let text = aiResult.response.text().trim();
        text = text.replace(/```json/g, '').replace(/```/g, '').trim();

        let criteria = {
            keyword: "",
            category: "",
            maxPrice: null,
            minPrice: null,
            condition: "",
            verifiedOnly: false,
            replyText: "沒問題！幫您挑選了以下商品："
        };

        try {
            criteria = { ...criteria, ...JSON.parse(text) };
        } catch (parseErr) {
            console.error("⚠️ AI 回傳 JSON 解析失敗:", text);
        }

        // 隨機洗牌函式（Fisher-Yates Shuffle）
        const shuffleArray = (arr) => {
            const copy = [...arr];
            for (let i = copy.length - 1; i > 0; i--) {
                const j = Math.floor(Math.random() * (i + 1));
                [copy[i], copy[j]] = [copy[j], copy[i]];
            }
            return copy;
        };

        // 分類中英文相容對照表（確保不管資料庫存中文或英文都比對得到）
        const CATEGORY_MAP = {
            books: ['books', 'book', '書籍', '書', '參考書', '二手書', '書籍雜誌', '文具書籍'],
            electronics: ['electronics', '3c', '電子產品', '3c家電', '耳機', '手機'],
            furniture: ['furniture', '家具', '居家', '生活用品'],
            fashion: ['fashion', '服飾', '衣服', '穿搭', '配件'],
            sports: ['sports', '運動', '健身'],
            toys: ['toys', '玩具', '公仔', '玩偶'],
            idol: ['idol', '偶像', '周邊', '追星'],
            other: ['other', '其他']
        };

        // 商品狀況中英文相容對照表
        const CONDITION_MAP = {
            'new': ['new', '全新'],
            'like-new': ['like-new', '近全新'],
            'excellent': ['excellent', '極佳'],
            'good': ['good', '良好'],
            'fair': ['fair', '尚可', '普通']
        };

        // 直接從買家原句偵測分類（防止 AI 漏填或填成 other）
        const detectCategoryFromMessage = (msg) => {
            const lower = msg.toLowerCase();
            if (lower.includes('書包')) return '';
            for (const [catKey, keywords] of Object.entries(CATEGORY_MAP)) {
                if (catKey === 'other') continue;
                if (keywords.some(kw => lower.includes(kw))) return catKey;
            }
            return '';
        };

        const detectedCat = detectCategoryFromMessage(message);
        const targetCategory = detectedCat || (criteria.category && criteria.category !== 'other' ? criteria.category : '');

        // 把「二手書、參考書」這類泛稱從 keyword 清掉，避免拿去比對書名時把書濾掉
        let cleanKeyword = (criteria.keyword || '')
            .replace(/(二手書|參考書|書籍|課本|講義|教材|小說|漫畫|衣服|服飾|玩具|家具|商品|好物|或|的)/g, '')
            .trim();
        if (cleanKeyword === '書') cleanKeyword = '';

        // 輔助判斷：商品是否屬於 AI 解析出的分類
        const isSameCategory = (product, targetCategory) => {
            if (!targetCategory) return true;
            const target = targetCategory.toLowerCase();
            const pCat = (product.category || '').toLowerCase();
            const aliases = CATEGORY_MAP[target] || [target];

            // 1. 先比對資料庫的 category 欄位
            if (aliases.some(alias => pCat.includes(alias))) return true;

            // 2. 如果是找書，額外檢查標題/標籤有沒有書相關字眼（防止當初上架分類選成「其他」）
            if (target === 'books') {
                const textToSearch = `${product.title} ${product.tags.join(' ')}`.toLowerCase();
                if (['書', '多益', '課本', '原理', '小說', '漫畫', '參考書', '講義', '教材'].some(w => textToSearch.includes(w))) {
                    return true;
                }
            }
            return false;
        };

        // 輔助判斷：商品狀況是否符合
        const isSameCondition = (productCondition, targetCondition) => {
            if (!targetCondition) return true;
            const target = targetCondition.toLowerCase();
            const pCond = (productCondition || '').toLowerCase();
            const aliases = CONDITION_MAP[target] || [target];
            return aliases.some(alias => pCond === alias);
        };

        // 2. 從 Firestore 撈出所有「上架中且有庫存」的商品
        const snapshot = await db.collection('products').get();
        let allAvailable = snapshot.docs
            .map(doc => {
                const data = doc.data();
                // 防止 stock 是 null、空字串 "" 或 NaN 時被誤判成 0
                const parsedStock = (data.stock === undefined || data.stock === null || data.stock === '')
                    ? 1
                    : Number(data.stock);
                return {
                    id: doc.id,
                    title: data.title || "",
                    description: data.description || "",
                    category: data.category || "",
                    condition: data.condition || "",
                    price: Number(data.price) || 0,
                    stock: Number.isNaN(parsedStock) ? 1 : parsedStock,
                    status: String(data.status || '上架中').trim(),
                    verifiedBadge: Boolean(data.verifiedBadge),
                    tags: Array.isArray(data.tags) ? data.tags : [],
                    image: data.images && data.images.length > 0 ? data.images[0] : "",
                    createdAt: data.createdAt?.seconds || 0
                };
            })
            // 改為只排除「已售出 / 已下架」，避免英文或不同寫法的狀態被誤刪
            .filter(p => !['已售出', '已下架', 'sold', 'inactive'].includes(p.status.toLowerCase()) && p.stock > 0);

        
        // 3. 依照 AI 解析出的條件過濾商品
        let matched = allAvailable.filter(p => {
            if (targetCategory && !isSameCategory(p, targetCategory)) return false; // ⬅️ 改這行
            if (criteria.maxPrice !== null && p.price > criteria.maxPrice) return false;
            if (criteria.minPrice !== null && p.price < criteria.minPrice) return false;
            if (criteria.condition && !isSameCondition(p.condition, criteria.condition)) return false;
            if (criteria.verifiedOnly && !p.verifiedBadge) return false;

            if (cleanKeyword) { // ⬅️ 改這行
                const kw = cleanKeyword.toLowerCase(); // ⬅️ 改這行
                const inTitle = p.title.toLowerCase().includes(kw);
                const inDesc = p.description.toLowerCase().includes(kw);
                const inTags = p.tags.some(tag => String(tag).toLowerCase().includes(kw));
                if (!inTitle && !inDesc && !inTags) return false;
            }
            return true;
        });

        let finalReply = criteria.replyText;

        // 4. 保底推薦機制 + 隨機抽取
        if (matched.length === 0) {
            let fallback = allAvailable.filter(p => targetCategory && isSameCategory(p, targetCategory)); // ⬅️ 改這行

            if (fallback.length > 0) {
                // 有找到同分類商品（例如：沒「良好」的書，但有其他狀況的書）-> 隨機抽最多 4 件
                matched = shuffleArray(fallback).slice(0, 4);
                finalReply = "目前沒有完全符合條件（如新舊狀況或預算）的款式，不過幫您找到同類型的商品參考看看！";
            } else {
                // 連同分類都沒有，才退回從全站隨機推薦 3 件好物
                matched = shuffleArray(allAvailable).slice(0, 3);
                finalReply = matched.length > 0
                    ? "目前沒有完全符合條件的商品，不過先隨機推薦幾件人氣好物給您參考看看！"
                    : "目前賣場還沒有上架中的商品喔，歡迎之後再來逛逛！";
            }
        } else {
            // 有符合條件的商品 -> 隨機抽最多 4 件
            matched = shuffleArray(matched).slice(0, 4);
        }

        res.status(200).json({
            success: true,
            reply: finalReply,
            products: matched.map(p => ({
                id: p.id,
                title: p.title,
                price: p.price,
                image: p.image,
                condition: p.condition,
                verifiedBadge: p.verifiedBadge
            })),
            // 測試用：確認後端到底撈到哪些書、分類跟狀態是什麼
            debug: {
                targetCategory,
                criteria,
                totalInDb: snapshot.docs.length,
                availableCount: allAvailable.length,
                allItems: allAvailable.map(p => ({
                    title: p.title,
                    category: p.category,
                    condition: p.condition,
                    status: p.status,
                    stock: p.stock
                }))
            }
        });

    } catch (error) {
        console.error('❌ AI 購物小幫手搜尋失敗:', error);
        res.status(500).json({
            success: false,
            reply: '小幫手目前有點忙碌，請稍後再試一次，或直接使用上方搜尋欄喔！',
            products: []
        });
    }
});


// ✅ 加上這段，當你直接打開後端網址時就會看到成功訊息
app.get('/', (req, res) => {
    res.send('✅ 二手拍賣 API 伺服器成功上線運行中！');
});
module.exports = app;