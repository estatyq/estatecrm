export default function Login() {
  return (
    <div className="h-full flex items-center justify-center">
      <div className="w-80 rounded-lg border border-slate-200 bg-white p-6 shadow-sm">
        <h1 className="text-lg font-semibold mb-1">Mapest CRM</h1>
        <p className="text-sm text-slate-500 mb-4">Вхід для агентств</p>
        <button
          className="w-full rounded-md bg-slate-900 text-white py-2 text-sm hover:bg-slate-800"
          onClick={() => (window.location.href = '/api/auth/telegram')}
        >
          Увійти через Telegram
        </button>
      </div>
    </div>
  );
}
