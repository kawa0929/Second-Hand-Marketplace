import React, { useState, useRef, useEffect } from 'react';
import { MessageCircle, X, Send, Sparkles, ShieldCheck, Loader2 } from 'lucide-react';

interface ProductCard {
    id: string;
    title: string;
    price: number;
    image: string;
    condition?: string;
    verifiedBadge?: boolean;
}

interface Message {
    id: string;
    sender: 'user' | 'bot';
    text: string;
    products?: ProductCard[];
}

// 👉 如果你們專案有設定後端網址的環境變數，會自動讀取；沒有的話預設連本機 3001
const API_BASE_URL =
    (import.meta as any).env?.VITE_API_URL ||
    ((import.meta as any).env?.DEV ? 'http://localhost:3001' : '');

// 預設的 3 個快速引導按鈕（Demo 時最穩！）
const QUICK_PROMPTS = [
    '我想找 500 元以下的好物',
    '推薦狀況不差的藍芽耳機',
    '我想找狀況良好的二手書或參考書',
];

interface ChatBotProps {
    onNavigate?: (page: string, productId?: string) => void;
}

export const ChatBot: React.FC<ChatBotProps> = ({ onNavigate }) => {
    const [isOpen, setIsOpen] = useState(false);
    const [input, setInput] = useState('');
    const [isLoading, setIsLoading] = useState(false);
    const [messages, setMessages] = useState<Message[]>([
        {
            id: 'welcome',
            sender: 'bot',
            text: '嗨！✨\n告訴我你想找什麼商品、預算多少，我馬上幫你從架上挑選！',
        },
    ]);

    const messagesEndRef = useRef<HTMLDivElement>(null);

    // 每次有新訊息時自動捲動到最底部
    useEffect(() => {
        messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }, [messages, isLoading]);

    const handleSendMessage = async (textToSend?: string) => {
        const query = (textToSend ?? input).trim();
        if (!query || isLoading) return;

        // 1. 先把買家的訊息加到畫面上
        const userMsg: Message = {
            id: Date.now().toString(),
            sender: 'user',
            text: query,
        };
        setMessages((prev) => [...prev, userMsg]);
        setInput('');
        setIsLoading(true);

        try {
            // 2. 呼叫剛剛在後端寫好的 /api/chat-search
            const res = await fetch(`${API_BASE_URL}/api/chat-search`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ message: query }),
            });

            const data = await res.json();

            const botMsg: Message = {
                id: (Date.now() + 1).toString(),
                sender: 'bot',
                text: data.reply || '幫您找到以下商品：',
                products: data.products || [],
            };
            setMessages((prev) => [...prev, botMsg]);
        } catch (error) {
            console.error('聊天機器人連線失敗:', error);
            setMessages((prev) => [
                ...prev,
                {
                    id: (Date.now() + 1).toString(),
                    sender: 'bot',
                    text: '哎呀，小幫手暫時連不上伺服器，請確認後端有啟動或稍後再試喔！',
                },
            ]);
        } finally {
            setIsLoading(false);
        }
    };

    const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
        if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
            handleSendMessage();
        }
    };

    const handleProductClick = (productId: string) => {
        setIsOpen(false);
        if (onNavigate) {
            // ⚠️ 如果 App.tsx 裡商品頁面的名稱是 'product' 而非 'product-detail'，改這裡即可
            onNavigate('product-detail', productId);
        }
    };

    return (
        <div className="fixed bottom-6 right-6 z-50 flex flex-col items-end">
            {/* 展開後的聊天視窗 */}
            {isOpen && (
                <div className="mb-4 w-80 sm:w-96 h-[500px] bg-white rounded-2xl shadow-2xl border border-gray-200 flex flex-col overflow-hidden">
                    {/* 頂部標題列 */}
                    <div className="bg-blue-600 text-white px-4 py-3 flex items-center justify-between">
                        <div className="flex items-center gap-2">
                            <Sparkles className="w-5 h-5" />
                            <div>
                                <h3 className="font-bold text-sm">購物小幫手</h3>
                                <p className="text-xs text-blue-100">說出需求，幫你精準找好物</p>
                            </div>
                        </div>
                        <button
                            onClick={() => setIsOpen(false)}
                            className="p-1 hover:bg-blue-700 rounded-full transition"
                            aria-label="關閉聊天室"
                        >
                            <X className="w-5 h-5" />
                        </button>
                    </div>

                    {/* 對話內容區 */}
                    <div className="flex-1 overflow-y-auto p-4 space-y-4 bg-gray-50">
                        {messages.map((msg) => (
                            <div
                                key={msg.id}
                                className={`flex flex-col ${msg.sender === 'user' ? 'items-end' : 'items-start'
                                    }`}
                            >
                                {/* 文字氣泡 */}
                                <div
                                    className={`max-w-[85%] rounded-2xl px-3.5 py-2.5 text-sm whitespace-pre-line ${msg.sender === 'user'
                                            ? 'bg-blue-600 text-white rounded-br-none'
                                            : 'bg-white text-gray-800 border border-gray-200 rounded-bl-none shadow-sm'
                                        }`}
                                >
                                    {msg.text}
                                </div>

                                {/* 商品推薦小卡片 */}
                                {msg.products && msg.products.length > 0 && (
                                    <div className="mt-2 w-full space-y-2">
                                        {msg.products.map((product) => (
                                            <button
                                                key={product.id}
                                                type="button"
                                                onClick={() => handleProductClick(product.id)}
                                                className="w-full text-left flex items-center gap-3 p-2 bg-white rounded-xl border border-gray-200 hover:border-blue-400 hover:shadow-md transition cursor-pointer"
                                            >
                                                <img
                                                    src={product.image || 'https://via.placeholder.com/64?text=No+Image'}
                                                    alt={product.title}
                                                    className="w-14 h-14 object-cover rounded-lg flex-shrink-0 bg-gray-100"
                                                />
                                                <div className="flex-1 min-w-0">
                                                    <p className="text-sm font-medium text-gray-900 truncate">
                                                        {product.title}
                                                    </p>
                                                    <div className="flex items-center justify-between mt-1">
                                                        <span className="text-sm font-bold text-blue-600">
                                                            NT$ {product.price.toLocaleString()}
                                                        </span>
                                                        {product.verifiedBadge && (
                                                            <span className="inline-flex items-center gap-0.5 text-[11px] text-emerald-700 bg-emerald-50 px-1.5 py-0.5 rounded-full">
                                                                <ShieldCheck className="w-3 h-3" />
                                                                實拍認證
                                                            </span>
                                                        )}
                                                    </div>
                                                </div>
                                            </button>
                                        ))}
                                    </div>
                                )}
                            </div>
                        ))}

                        {/* 快速引導按鈕（只在剛打開、還沒開始對話時顯示） */}
                        {messages.length === 1 && (
                            <div className="flex flex-wrap gap-2 pt-1">
                                {QUICK_PROMPTS.map((prompt) => (
                                    <button
                                        key={prompt}
                                        onClick={() => handleSendMessage(prompt)}
                                        className="text-xs bg-white border border-blue-200 text-blue-700 hover:bg-blue-50 px-3 py-1.5 rounded-full transition shadow-sm"
                                    >
                                        {prompt}
                                    </button>
                                ))}
                            </div>
                        )}

                        {/* AI 思考中動畫 */}
                        {isLoading && (
                            <div className="flex items-center gap-2 text-xs text-gray-500">
                                <Loader2 className="w-4 h-4 animate-spin text-blue-600" />
                                <span>AI 正在幫您翻找商品...</span>
                            </div>
                        )}

                        <div ref={messagesEndRef} />
                    </div>

                    {/* 底部輸入框 */}
                    <div className="p-3 bg-white border-t border-gray-200 flex items-center gap-2">
                        <input
                            type="text"
                            value={input}
                            onChange={(e) => setInput(e.target.value)}
                            onKeyDown={handleKeyDown}
                            placeholder="輸入需求，例如：1000元內耳機..."
                            disabled={isLoading}
                            className="flex-1 text-sm border border-gray-300 rounded-full px-4 py-2 focus:outline-none focus:border-blue-500 disabled:bg-gray-100"
                        />
                        <button
                            onClick={() => handleSendMessage()}
                            disabled={isLoading || !input.trim()}
                            className="p-2 bg-blue-600 text-white rounded-full hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed transition"
                            aria-label="送出訊息"
                        >
                            <Send className="w-4 h-4" />
                        </button>
                    </div>
                </div>
            )}

            {/* 右下角懸浮按鈕 */}
            <button
                onClick={() => setIsOpen(!isOpen)}
                className="w-14 h-14 bg-blue-600 hover:bg-blue-700 text-white rounded-full shadow-lg flex items-center justify-center transition-transform hover:scale-105"
                aria-label="開啟 AI 購物小幫手"
            >
                {isOpen ? <X className="w-6 h-6" /> : <MessageCircle className="w-6 h-6" />}
            </button>
        </div>
    );
};

export default ChatBot;