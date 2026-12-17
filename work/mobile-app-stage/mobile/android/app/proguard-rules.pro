# Add project specific ProGuard rules here.
# By default, the flags in this file are appended to flags specified
# in /usr/local/Cellar/android-sdk/24.3.3/tools/proguard/proguard-android.txt
# You can edit the include path and order by changing the proguardFiles
# directive in build.gradle.
#
# For more details, see
#   http://developer.android.com/guide/developing/tools/proguard.html

-keep class com.facebook.react.turbomodule.** { *; }

# Add any project specific keep options here:
-keep class expo.modules.lanpinnedfetch.** { *; }
-keep class expo.modules.sqlite.** { *; }
-keep class com.reactnativecommunity.webview.** { *; }
-keep class expo.modules.camera.** { *; }

-keep @androidx.annotation.Keep class * { *; }
-keepclassmembers class * {
    @androidx.annotation.Keep <fields>;
    @androidx.annotation.Keep <methods>;
    @android.webkit.JavascriptInterface <methods>;
}
-keepclasseswithmembernames,includedescriptorclasses class * {
    native <methods>;
}
