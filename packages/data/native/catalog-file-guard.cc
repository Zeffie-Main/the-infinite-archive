#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <dpapi.h>
#include <wincrypt.h>
#include <node_api.h>
#include <string>
#include <vector>

struct Guard {
  HANDLE file = INVALID_HANDLE_VALUE;
  std::vector<HANDLE> parents;
  BY_HANDLE_FILE_INFORMATION identity{};
  std::wstring path;
  bool cleaned = false;
  void close() {
    if (file != INVALID_HANDLE_VALUE) { CloseHandle(file); file = INVALID_HANDLE_VALUE; }
    for (HANDLE handle : parents) CloseHandle(handle);
    parents.clear();
  }
};
static const napi_type_tag guard_tag = {0x757a01e93c8c32aaULL, 0xe0b9ddc28bfe814bULL};
static void cleanup(void* data) { auto* g = static_cast<Guard*>(data); g->close(); g->cleaned = true; }
static void finalize(napi_env env, void* data, void*) {
  auto* g = static_cast<Guard*>(data);
  if (!g->cleaned) napi_remove_env_cleanup_hook(env, cleanup, g);
  g->close(); delete g;
}
static napi_value fail(napi_env env, const char* operation, DWORD code = GetLastError()) {
  std::string message = std::string(operation) + " (Windows error " + std::to_string(code) + ")";
  napi_throw_error(env, "MTG_CATALOG_GUARD", message.c_str()); return nullptr;
}
static Guard* receiver(napi_env env, napi_callback_info info) {
  napi_value self; bool tagged = false; void* data = nullptr;
  if (napi_get_cb_info(env, info, nullptr, nullptr, &self, nullptr) != napi_ok ||
      napi_check_object_type_tag(env, self, &guard_tag, &tagged) != napi_ok || !tagged ||
      napi_unwrap(env, self, &data) != napi_ok) {
    napi_throw_type_error(env, nullptr, "Invalid catalog guard receiver"); return nullptr;
  }
  return static_cast<Guard*>(data);
}
static napi_value close_guard(napi_env env, napi_callback_info info) {
  auto* g = receiver(env, info); if (!g) return nullptr;
  g->close(); napi_value result; napi_get_undefined(env, &result); return result;
}
static bool same_file(const BY_HANDLE_FILE_INFORMATION& a, const BY_HANDLE_FILE_INFORMATION& b) {
  return a.dwVolumeSerialNumber == b.dwVolumeSerialNumber && a.nFileIndexHigh == b.nFileIndexHigh &&
    a.nFileIndexLow == b.nFileIndexLow && a.nNumberOfLinks == 1 && b.nNumberOfLinks == 1;
}
static napi_value assert_held(napi_env env, napi_callback_info info) {
  auto* g = receiver(env, info); if (!g) return nullptr;
  if (g->file == INVALID_HANDLE_VALUE) return fail(env, "Catalog guard has been released", ERROR_INVALID_HANDLE);
  HANDLE check = CreateFileW(g->path.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr,
    OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  if (check == INVALID_HANDLE_VALUE) return fail(env, "Guarded catalog path cannot be reopened");
  BY_HANDLE_FILE_INFORMATION current{};
  bool valid = GetFileInformationByHandle(check, &current) && same_file(g->identity, current) &&
    !(current.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY));
  CloseHandle(check);
  if (!valid) return fail(env, "Guarded catalog identity changed", ERROR_INVALID_DATA);
  napi_value result; napi_get_undefined(env, &result); return result;
}
static napi_value open_guard(napi_env env, napi_callback_info info) {
  napi_value arg; size_t argc = 1, length = 0;
  if (napi_get_cb_info(env, info, &argc, &arg, nullptr, nullptr) != napi_ok || argc != 1 ||
      napi_get_value_string_utf16(env, arg, nullptr, 0, &length) != napi_ok) {
    napi_throw_type_error(env, nullptr, "Expected an absolute plain local file path"); return nullptr;
  }
  std::vector<char16_t> buffer(length + 1);
  napi_get_value_string_utf16(env, arg, buffer.data(), buffer.size(), &length);
  std::wstring path(reinterpret_cast<wchar_t*>(buffer.data()), length);
  if (path.size() < 4 || !((path[0] >= L'A' && path[0] <= L'Z') || (path[0] >= L'a' && path[0] <= L'z')) ||
      path[1] != L':' || path[2] != L'\\' || path.find(L':', 2) != std::wstring::npos ||
      path.find(L'\0') != std::wstring::npos || path.find(L'/') != std::wstring::npos) {
    return fail(env, "Unsupported catalog path", ERROR_INVALID_NAME);
  }
  auto* g = new Guard(); g->path = path;
  for (size_t pos = 3; pos <= path.size(); ++pos) {
    if (pos < path.size() && path[pos] != L'\\') continue;
    size_t start = path.rfind(L'\\', pos - 1) + 1;
    std::wstring part = path.substr(start, pos - start);
    if (part.empty() || part == L"." || part == L".." || part.back() == L'.' || part.back() == L' ') {
      g->close(); delete g; return fail(env, "Noncanonical catalog path", ERROR_INVALID_NAME);
    }
    if (pos == path.size()) break;
    // A metadata-only handle still excludes DELETE sharing. Zero desired
    // access supports ancestors that permit traversal but not attribute reads.
    HANDLE parent = CreateFileW(path.substr(0, pos).c_str(), 0,
      FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING,
      FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
    BY_HANDLE_FILE_INFORMATION parent_info{};
    if (parent == INVALID_HANDLE_VALUE || !GetFileInformationByHandle(parent, &parent_info) ||
        !(parent_info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) || (parent_info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)) {
      DWORD code = parent == INVALID_HANDLE_VALUE ? GetLastError() : ERROR_INVALID_DATA;
      if (parent != INVALID_HANDLE_VALUE) CloseHandle(parent);
      std::string operation = "Cannot protect plain catalog parent at path offset " + std::to_string(pos);
      g->close(); delete g; return fail(env, operation.c_str(), code);
    }
    g->parents.push_back(parent);
  }
  g->file = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING,
    FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_SEQUENTIAL_SCAN, nullptr);
  if (g->file == INVALID_HANDLE_VALUE) {
    DWORD code = GetLastError(); g->close(); delete g; return fail(env, "Cannot guard catalog against writes/replacement", code);
  }
  if (!GetFileInformationByHandle(g->file, &g->identity) || g->identity.nNumberOfLinks != 1 ||
      (g->identity.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT))) {
    g->close(); delete g; return fail(env, "Catalog must be a plain file with one link", ERROR_INVALID_DATA);
  }
  napi_value result, identity; napi_create_object(env, &result);
  if (napi_wrap(env, result, g, finalize, nullptr, nullptr) != napi_ok) {
    g->close(); delete g; return fail(env, "Cannot register catalog guard", ERROR_NOT_ENOUGH_MEMORY);
  }
  napi_type_tag_object(env, result, &guard_tag);
  napi_add_env_cleanup_hook(env, cleanup, g);
  std::string id = std::to_string(g->identity.dwVolumeSerialNumber) + ":" +
    std::to_string(g->identity.nFileIndexHigh) + ":" + std::to_string(g->identity.nFileIndexLow);
  napi_create_string_utf8(env, id.c_str(), id.size(), &identity);
  napi_set_named_property(env, result, "identity", identity);
  napi_property_descriptor methods[] = {
    {"close", nullptr, close_guard, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"assertHeld", nullptr, assert_held, nullptr, nullptr, nullptr, napi_default, nullptr}
  };
  napi_define_properties(env, result, 2, methods); return result;
}
static napi_value lower_thread_priority(napi_env env, napi_callback_info) {
  if (!SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL)) return fail(env, "Cannot lower catalog verification priority");
  napi_value result; napi_get_undefined(env, &result); return result;
}
static bool string_argument(napi_env env, napi_callback_info info, std::string& value, const char* message) {
  napi_value arg; size_t argc = 1, length = 0;
  if (napi_get_cb_info(env, info, &argc, &arg, nullptr, nullptr) != napi_ok || argc != 1 ||
      napi_get_value_string_utf8(env, arg, nullptr, 0, &length) != napi_ok) {
    napi_throw_type_error(env, nullptr, message); return false;
  }
  value.resize(length + 1);
  size_t written = 0;
  if (napi_get_value_string_utf8(env, arg, value.data(), value.size(), &written) != napi_ok) {
    napi_throw_type_error(env, nullptr, message); return false;
  }
  value.resize(written); return true;
}
static bool encode_base64(const BYTE* bytes, DWORD size, std::string& output) {
  DWORD length = 0;
  if (!CryptBinaryToStringA(bytes, size, CRYPT_STRING_BASE64 | CRYPT_STRING_NOCRLF, nullptr, &length)) return false;
  output.resize(length);
  if (!CryptBinaryToStringA(bytes, size, CRYPT_STRING_BASE64 | CRYPT_STRING_NOCRLF, output.data(), &length)) return false;
  output.resize(length);
  while (!output.empty() && output.back() == '\0') output.pop_back();
  return true;
}
static bool decode_base64(const std::string& input, std::vector<BYTE>& output) {
  DWORD length = 0;
  if (!CryptStringToBinaryA(input.c_str(), static_cast<DWORD>(input.size()), CRYPT_STRING_BASE64, nullptr, &length, nullptr, nullptr)) return false;
  output.resize(length);
  if (length == 0 || !CryptStringToBinaryA(input.c_str(), static_cast<DWORD>(input.size()), CRYPT_STRING_BASE64, output.data(), &length, nullptr, nullptr)) return false;
  output.resize(length); return true;
}
static napi_value seal_stamp(napi_env env, napi_callback_info info) {
  std::string input;
  if (!string_argument(env, info, input, "Catalog stamp must be text")) return nullptr;
  DATA_BLOB clear{static_cast<DWORD>(input.size()), reinterpret_cast<BYTE*>(input.data())}, sealed{};
  if (!CryptProtectData(&clear, L"mtg-tool catalog verification stamp", nullptr, nullptr, nullptr,
      CRYPTPROTECT_UI_FORBIDDEN, &sealed)) return fail(env, "Cannot seal catalog stamp");
  std::string output; bool encoded = encode_base64(sealed.pbData, sealed.cbData, output);
  LocalFree(sealed.pbData);
  if (!encoded) return fail(env, "Cannot encode catalog stamp");
  napi_value result;
  if (napi_create_string_utf8(env, output.c_str(), output.size(), &result) != napi_ok)
    return fail(env, "Cannot return catalog stamp");
  return result;
}
static napi_value unseal_stamp(napi_env env, napi_callback_info info) {
  std::string input; std::vector<BYTE> sealed;
  if (!string_argument(env, info, input, "Catalog stamp must be text")) return nullptr;
  if (!decode_base64(input, sealed)) return fail(env, "Catalog stamp is not a sealed marker");
  DATA_BLOB current{static_cast<DWORD>(sealed.size()), sealed.data()}, clear{};
  if (!CryptUnprotectData(&current, nullptr, nullptr, nullptr, nullptr, CRYPTPROTECT_UI_FORBIDDEN, &clear))
    return fail(env, "Catalog stamp seal is invalid");
  napi_value result;
  napi_status status = napi_create_string_utf8(env, reinterpret_cast<const char*>(clear.pbData), clear.cbData, &result);
  LocalFree(clear.pbData);
  if (status != napi_ok) return fail(env, "Cannot decode catalog stamp");
  return result;
}
static napi_value initialize(napi_env env, napi_value exports) {
  napi_value open; napi_create_function(env, "open", NAPI_AUTO_LENGTH, open_guard, nullptr, &open);
  napi_set_named_property(env, exports, "open", open);
  napi_value lower; napi_create_function(env, "lowerThreadPriority", NAPI_AUTO_LENGTH, lower_thread_priority, nullptr, &lower);
  napi_set_named_property(env, exports, "lowerThreadPriority", lower);
  napi_value seal; napi_create_function(env, "seal", NAPI_AUTO_LENGTH, seal_stamp, nullptr, &seal);
  napi_set_named_property(env, exports, "seal", seal);
  napi_value unseal; napi_create_function(env, "unseal", NAPI_AUTO_LENGTH, unseal_stamp, nullptr, &unseal);
  napi_set_named_property(env, exports, "unseal", unseal); return exports;
}
NAPI_MODULE(NODE_GYP_MODULE_NAME, initialize)
