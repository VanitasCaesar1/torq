#include <jni.h>
#include "ReactNativeTorqOnLoad.hpp"

JNIEXPORT jint JNICALL JNI_OnLoad(JavaVM* vm, void*) {
  return margelo::nitro::torq::reactnative::initialize(vm);
}
