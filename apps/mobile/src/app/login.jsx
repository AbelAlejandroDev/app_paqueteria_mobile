import { useState } from "react";
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  ScrollView,
  Text,
  TextInput,
  TouchableOpacity,
  useWindowDimensions,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { Link, router, useLocalSearchParams } from "expo-router";
import { useForm, Controller } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { AlertCircle, Eye, EyeOff, Lock, Mail } from "lucide-react-native";

import { useAuth } from "@/context/AuthContext";
import BrandIdentity from "@/components/common/brand-identity";
import { brand } from "@/lib/brand";
import { cn } from "@/lib/utils";
import { loginErrorMessage, sessionEndedMessage } from "@/lib/auth-messages";
import { INPUT_MIN_HEIGHT, inputTextStyle } from "@/components/ui/input";
import { useQuery } from "@tanstack/react-query";
import * as WebBrowser from "expo-web-browser";
import { api } from "@/lib/api";
import { parsePublicLegal, privacyPolicyFor, publicLegalPath } from "@/lib/legal-links";

/**
 * Politica de privacidad antes de iniciar sesion (Apple la pide sin cuenta):
 * GET /public/legal?tenant=<la de esta app>. Mientras carga no hay enlace; si el
 * backend dice null, tampoco; si no responde, la de la marca (lib/legal-links).
 */
function usePublicPrivacyPolicy() {
  const query = useQuery({
    queryKey: ["public-legal", brand.tenantSlug],
    queryFn: async () => (await api.get(publicLegalPath(brand.tenantSlug))).data,
    staleTime: 5 * 60 * 1000,
    retry: 1,
  });
  if (query.isPending) return null;
  const serverLegal = query.isSuccess ? parsePublicLegal(query.data, brand.tenantSlug) : null;
  return privacyPolicyFor(brand.tenantSlug, brand, serverLegal);
}

const loginSchema = z.object({
  email: z.string().email("Enter a valid email."),
  password: z.string().min(1, "Password is required."),
});

function Field({ control, name, placeholder, icon: Icon, error, secure, ...inputProps }) {
  const [hidden, setHidden] = useState(!!secure);

  return (
    <View className="gap-1.5">
      <View
        className={cn(
          "flex-row items-center rounded-[10px] border bg-card px-3",
          error ? "border-destructive" : "border-input"
        )}
        // Mas alto que el resto de campos: es la primera pantalla y la mas usada.
        style={{ minHeight: INPUT_MIN_HEIGHT + 4 }}
      >
        <Icon size={18} color="#A3A19E" />
        <Controller
          control={control}
          name={name}
          render={({ field: { onChange, onBlur, value } }) => (
            <TextInput
              className="ml-2.5 flex-1 self-stretch font-brand text-base text-foreground"
              style={inputTextStyle}
              placeholder={placeholder}
              placeholderTextColor="#94a3b8"
              value={value}
              onChangeText={onChange}
              onBlur={onBlur}
              secureTextEntry={hidden}
              {...inputProps}
            />
          )}
        />
        {secure ? (
          <TouchableOpacity onPress={() => setHidden((v) => !v)} hitSlop={10}>
            {hidden ? <EyeOff size={18} color="#A3A19E" /> : <Eye size={18} color="#A3A19E" />}
          </TouchableOpacity>
        ) : null}
      </View>
      {error ? <Text className="ml-1 font-brand text-sm text-destructive">{error}</Text> : null}
    </View>
  );
}

export default function LoginScreen() {
  const { login } = useAuth();
  const privacyPolicy = usePublicPrivacyPolicy();
  // Si la sesion termino sola (p. ej. se cambio la contraseña en otro
  // dispositivo), se explica arriba del formulario.
  const { reason } = useLocalSearchParams();
  const sessionNotice = sessionEndedMessage(typeof reason === "string" ? reason : "");
  const [activationMessage, setActivationMessage] = useState("");
  const [formError, setFormError] = useState("");
  // Telefonos de 360 dp como el Galaxy A06: con los margenes de pantalla y de
  // tarjeta completos, al formulario le quedaba poco mas de 270 dp.
  const compact = useWindowDimensions().width < 380;

  const {
    control,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm({
    resolver: zodResolver(loginSchema),
    defaultValues: { email: "", password: "" },
  });

  const onSubmit = async (values) => {
    setActivationMessage("");
    setFormError("");

    const result = await login(values.email, values.password);

    if (result.ok) {
      router.replace("/");
      return;
    }

    if (result.code === "ACCOUNT_NOT_ACTIVATED") {
      setActivationMessage(
        result.message || "Please use your activation link to create your password."
      );
      return;
    }

    setFormError(loginErrorMessage(result));
  };

  return (
    <SafeAreaView className="flex-1 bg-background">
      <KeyboardAvoidingView
        className="flex-1"
        // Tambien en Android: con edge-to-edge la ventana ya no se encoge sola al
        // abrir el teclado, y en un telefono de 800 dp tapaba password y Sign in.
        behavior="padding"
      >
        <ScrollView
          // Centrado optico: mas aire abajo que arriba, para que en pantallas
          // altas la tarjeta no quede flotando en mitad de un hueco.
          contentContainerClassName={cn("flex-grow justify-center", compact ? "px-4 pt-6 pb-12" : "px-6 pt-8 pb-20")}
          keyboardShouldPersistTaps="handled"
        >
          <View
            // Ancho maximo: en tablets y pantallas anchas no se estira de borde a borde.
            className={cn("w-full max-w-[440px] self-center rounded-2xl border border-border bg-card", compact ? "px-5 py-6" : "p-6")}
            style={{ shadowColor: brand.palette.shadow, shadowOpacity: 0.06, shadowRadius: 14, shadowOffset: { width: 0, height: 3 }, elevation: 2 }}
          >
            <BrandIdentity centered className="mb-2" />
            <Text className="mb-8 text-center font-brand text-sm text-muted-foreground">
              Sign in to your mailbox
            </Text>

            <View className="gap-4">
              <Field
                control={control}
                name="email"
                placeholder="Email"
                icon={Mail}
                error={errors.email?.message}
                keyboardType="email-address"
                autoCapitalize="none"
                autoComplete="email"
                textContentType="emailAddress"
              />

              <Field
                control={control}
                name="password"
                placeholder="Password"
                icon={Lock}
                error={errors.password?.message}
                secure
                autoCapitalize="none"
                autoComplete="current-password"
                textContentType="password"
              />

              <View className="-mt-1 items-end">
                <Link href="/forgot-password" asChild>
                  <TouchableOpacity hitSlop={8} accessibilityRole="link">
                    <Text className="font-brand-semibold text-sm" style={{ color: brand.palette.glyph }}>
                      Forgot password?
                    </Text>
                  </TouchableOpacity>
                </Link>
              </View>

              {sessionNotice && !formError ? (
                <View className="flex-row gap-2 rounded-xl border border-amber-200 bg-amber-50 p-3" accessibilityRole="alert">
                  <AlertCircle size={18} color="#B45309" />
                  <Text className="flex-1 font-brand text-sm leading-5 text-amber-900">{sessionNotice}</Text>
                </View>
              ) : null}

              {activationMessage ? (
                <View className="flex-row gap-2 rounded-xl border border-amber-200 bg-amber-50 p-3">
                  <AlertCircle size={18} color="#B45309" />
                  <Text className="flex-1 font-brand text-sm leading-5 text-amber-900">
                    {activationMessage}
                  </Text>
                </View>
              ) : null}

              {/* Visible y anunciado: antes el error se perdia porque la
                  pantalla se recargaba con el 401 del login. */}
              {formError ? (
                <View
                  className="flex-row gap-2 rounded-xl border border-rose-200 bg-rose-50 p-3"
                  accessibilityRole="alert"
                  accessibilityLiveRegion="polite"
                >
                  <AlertCircle size={18} color="#BE123C" />
                  <Text className="flex-1 font-brand-semibold text-sm leading-5 text-rose-800">{formError}</Text>
                </View>
              ) : null}


              <TouchableOpacity
                className={cn(
                  "mt-2 items-center justify-center rounded-[10px] bg-primary px-4 py-2",
                  isSubmitting && "opacity-60"
                )}
                style={{ minHeight: INPUT_MIN_HEIGHT + 4 }}
                onPress={handleSubmit(onSubmit)}
                disabled={isSubmitting}
              >
                {isSubmitting ? (
                  <ActivityIndicator color={brand.primaryForeground} />
                ) : (
                  <Text className="font-brand-bold text-base text-primary-foreground">
                    Sign in
                  </Text>
                )}
              </TouchableOpacity>

              {privacyPolicy ? (
                <View className="items-center pt-1">
                  <TouchableOpacity
                    hitSlop={8}
                    accessibilityRole="link"
                    onPress={() => WebBrowser.openBrowserAsync(privacyPolicy.url)}
                  >
                    <Text className="font-brand-semibold text-sm" style={{ color: brand.palette.glyph }}>
                      Privacy Policy
                    </Text>
                  </TouchableOpacity>
                </View>
              ) : null}
            </View>
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}
