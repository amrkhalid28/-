// استيراد مكتبة idb لتسهيل التعامل مع IndexedDB
importScripts('https://cdn.jsdelivr.net/npm/idb@7/build/umd.js');

const STATIC_CACHE_NAME = 'daad-manager-static-v1';
const DYNAMIC_CACHE_NAME = 'daad-manager-dynamic-v1';
const SYNC_DB_NAME = 'daad-sync-db';

// قائمة بالملفات الأساسية للتطبيق (App Shell) التي سيتم تخزينها مؤقتًا
const APP_SHELL_FILES = [
  '/',
  '/index.html',
  '/auth/login.html', // Updated path
  '/auth/signup.html',
  '/auth/forgotPassword.بهhtml',
  '/auth/resetPassword.html',
  '/user-manual.html', // Assuming it's in public root
  '/css/style.css',
  '/js/app.js',
  'https://cdn.jsdelivr.net/npm/feather-icons/dist/feather.min.js',
  'https://cdn.jsdelivr.net/npm/chart.js',
  'https://i.ibb.co/spk67RPK/image.png' // أيقونة الإشعارات
];

// دالة لفتح قاعدة بيانات IndexedDB للطلبات المؤجلة
function openSyncDB() {
  return idb.openDB(SYNC_DB_NAME, 1, {
    upgrade(db) {
      if (!db.objectStoreNames.contains('sync-requests')) {
        db.createObjectStore('sync-requests', { keyPath: 'id', autoIncrement: true });
      }
    },
  });
}


self.addEventListener('install', event => {
  console.log('Service Worker installing.');
  // انتظر حتى يتم تخزين جميع ملفات App Shell
  event.waitUntil(
    caches.open(STATIC_CACHE_NAME).then(cache => {
      console.log('Precaching App Shell');
      return cache.addAll(APP_SHELL_FILES);
    })
  );
});

self.addEventListener('activate', event => {
  console.log('Service Worker activating.');
  // تنظيف الـ caches القديمة
  event.waitUntil(
    caches.keys().then(keys => {
      return Promise.all(keys
        .filter(key => key !== STATIC_CACHE_NAME && key !== DYNAMIC_CACHE_NAME)
        .map(key => caches.delete(key))
      );
    })
  );
});

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);

  // تجاهل طلبات غير GET للمزامنة في الخلفية
  if (event.request.method !== 'GET') {
    // استجابة فورية للطلبات التي لا نريد تخزينها مؤقتًا
    if (!event.request.url.startsWith(self.location.origin + '/api/')) {
        return event.respondWith(fetch(event.request));
    }

    event.respondWith(
      fetch(event.request).catch(err => {
        console.log('Fetch failed; queuing request for background sync', err);
        // تسجيل الطلب للمزامنة لاحقًا
        return self.registration.sync.register('sync-failed-requests').then(() => {
          // تخزين الطلب في IndexedDB
          return saveRequestForLater(event.request);
        }).then(() => {
          // إرجاع استجابة مؤقتة للواجهة الأمامية
          return new Response(JSON.stringify({ message: 'Request queued for sync' }), {
            headers: { 'Content-Type': 'application/json' }
          });
        });
      })
    );
    return;
  }

  // استراتيجية Stale-While-Revalidate لطلبات API
  if (url.pathname.startsWith('/api/')) {
    event.respondWith(
      caches.open(DYNAMIC_CACHE_NAME).then(cache => {
        return cache.match(event.request).then(response => {
          const fetchPromise = fetch(event.request)
            .then(networkResponse => {
              // تأكد من أن الاستجابة صالحة قبل تخزينها
              if (networkResponse && networkResponse.status === 200) {
                cache.put(event.request, networkResponse.clone());
              }
              return networkResponse;
            }).catch(err => console.error("Fetch failed:", err)); // التعامل مع أخطاء الشبكة بهدوء
          // أرجع النسخة المخزنة مؤقتًا فورًا، ثم قم بالتحديث في الخلفية
          return response || fetchPromise; // إذا كانت البيانات في الكاش، أرجعها، وإلا انتظر الشبكة
        });
      })
    );
  } 
  // استراتيجية Cache-First للملفات الثابتة
  else {
    event.respondWith(
      caches.match(event.request).then(response => {
        return response || fetch(event.request);
      })
    );
  }
});

// دالة لحفظ الطلب في IndexedDB
async function saveRequestForLater(request) {
  const db = await openSyncDB();
  const tx = db.transaction('sync-requests', 'readwrite');
  const clonedRequest = request.clone();
  const body = await clonedRequest.json();

  await tx.store.add({
    url: clonedRequest.url,
    method: clonedRequest.method,
    headers: Object.fromEntries(clonedRequest.headers.entries()),
    body: body
  });
  await tx.done;
}

// الاستماع لحدث المزامنة
self.addEventListener('sync', event => {
  console.log('Background sync event triggered:', event.tag);
  if (event.tag === 'sync-failed-requests') {
    event.waitUntil(replayQueuedRequests());
  }
});

// دالة لإعادة إرسال الطلبات المخزنة
async function replayQueuedRequests() {
  const db = await openSyncDB();
  const requests = await db.getAll('sync-requests');
  
  for (const req of requests) {
    console.log('Replaying request:', req);
    await fetch(req.url, {
      method: req.method,
      headers: req.headers,
      body: JSON.stringify(req.body)
    });
    await db.delete('sync-requests', req.id); // حذف الطلب بعد إرساله بنجاح
  }
}

// Listen for push notifications from the server
self.addEventListener('push', event => {
  const data = event.data.json();
  console.log('Push notification received:', data);
  const title = data.title || 'DAAD Manager';
  const options = {
    body: data.body,
    icon: data.icon || 'https://i.ibb.co/spk67RPK/image.png'
  };
  event.waitUntil(self.registration.showNotification(title, options));
});