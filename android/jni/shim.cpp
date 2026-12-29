#include <jni.h>
#include <cstdlib>
#include <cstring>
namespace node { int Start(int argc, char* argv[]); }

// Node expects its arguments side by side in one block of memory.
extern "C" JNIEXPORT jint JNICALL Java_in_lancomm_app_Core_startNode(JNIEnv* env, jclass, jobjectArray args) {
  int n = env->GetArrayLength(args);
  size_t total = 0;
  for (int i = 0; i < n; i++) total += env->GetStringUTFLength((jstring)env->GetObjectArrayElement(args, i)) + 1;
  char* block = (char*)calloc(total, 1);
  char** argv = (char**)calloc(n + 1, sizeof(char*));
  char* at = block;
  for (int i = 0; i < n; i++) {
    jstring s = (jstring)env->GetObjectArrayElement(args, i);
    const char* c = env->GetStringUTFChars(s, nullptr);
    argv[i] = at;
    strcpy(at, c);
    at += strlen(c) + 1;
    env->ReleaseStringUTFChars(s, c);
  }
  return node::Start(n, argv);
}
